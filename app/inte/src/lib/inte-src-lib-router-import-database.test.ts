import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { createRouterImportDatabase, type RouterImportContext } from '../../../prod/src/lib/prod-src-lib-router-import-database.js';

type Options = { expiry?: (deviceId:number,read:number)=>string|undefined; approvalMissing?: boolean; existing?: boolean; locked?: boolean; lowSequence?: boolean; changedRouter?: boolean; failAt?: 'device' | 'login' | 'audit' | 'commit' };
function fixture(options: Options = {}) {
  const context: RouterImportContext = { approvalId: '101', actor: 'fixture-admin', registrationId: 7, digest: 'ab'.repeat(32),
    targets: [{ username: 'guest-7-8-abcdef12', routerId: '*A' }, { username: 'guest-7-9-abcdef13', routerId: '*B' }], signal: new AbortController().signal };
  const commands: { text: string; values: unknown[] }[] = [];
  const releases: boolean[] = [];
  let connections = 0, snapshots = 0, accountReads = 0;
  const client = {
    async query(command: { text: string; values?: unknown[]; query_timeout?: number }) {
      assert.equal(command.query_timeout, 12000);
      const text = command.text, values = command.values ?? [];
      commands.push({ text, values });
      if (/^SELECT current_database/.test(text)) return { rows: [{ name: 'guest_portal_test' }] };
      if (/^SELECT pg_try_advisory_xact_lock/.test(text)) { assert.deepEqual(values, [7]); return { rows: [{ locked: !options.locked }] }; }
      if (/^SELECT id FROM public.admin_audit_log/.test(text)) {
        assert.deepEqual(values, ['101', 'fixture-admin', 7, context.digest, JSON.stringify(context.targets)]);
        for (const marker of ["actor_type='authentik_user'", "action='router_import_confirmed'", "metadata_json->>'state'='executing'", 'expiresAt', 'leaseUntil', 'FOR UPDATE']) assert.ok(text.includes(marker));
        return { rows: options.approvalMissing ? [] : [{ id: '101' }] };
      }
      if (/^SELECT 1 FROM public.registrations/.test(text)) {
        assert.deepEqual(values, [7, [8, 9], context.targets.map(target => target.username)]);
        return { rows: options.existing ? [{ present: 1 }] : [] };
      }
      if (/^SELECT nextval/.test(text)) return { rows: [{ registration_watermark: options.lowSequence ? '1' : '100', device_watermark: '100' }] };
      if ((options.failAt === 'device' && /^INSERT INTO public.registration_devices/.test(text)) ||
          (options.failAt === 'login' && /^INSERT INTO public.hotspot_logins/.test(text)) ||
          (options.failAt === 'commit' && text === 'COMMIT')) throw new Error('PRIVATE_DATABASE_ERROR_MUST_NOT_LEAK');
      if (/^INSERT INTO public.admin_audit_log/.test(text)) return { rows: options.failAt === 'audit' ? [] : [{ id: '102' }] };
      if (/^(BEGIN|SET LOCAL|INSERT INTO public.registrations|INSERT INTO public.registration_devices|INSERT INTO public.hotspot_logins|COMMIT|ROLLBACK)/.test(text)) return { rows: [] };
      throw new Error('Unexpected SQL in import test');
    },
    release(discard: boolean) { releases.push(discard); }
  } as unknown as PoolClient;
  const pool = { async connect() { connections++; return client; } } as unknown as Pick<Pool, 'connect'>;
  const executor = createRouterImportDatabase({ pool,
    async snapshot() {
      snapshots++;
      return { users: context.targets.map((target, index) => ({ username: target.username, id: options.changedRouter && snapshots > 1 && index === 0 ? '*C' : target.routerId })), sessions: [], cookies: [] };
    },
    async readAccount(username) {
      accountReads++;
      const target = context.targets.find(value => value.username === username);
      assert.ok(target);
      const deviceId = Number(username.split('-')[2]);
      return { username, registrationId: 7, deviceId, routerId: target.routerId, profile: 'day', disabled: deviceId === 9, macAddress: null,
        ...(options.expiry ? {expiresAt:options.expiry(deviceId,accountReads)} : {}),
        limitUptime: '1d', uptime: '1h', credential: { ciphertext: 'TEST_CIPHERTEXT', iv: 'TEST_IV', tag: 'TEST_TAG' } };
    }
  });
  return { executor, context, commands, releases, counts: () => ({ connections, snapshots, accountReads }) };
}

for(const mixed of [false,true]) test('DB import: exact marker parameters and unknown start / mixed='+mixed,async()=>{
  const at=new Date(Date.now()+172800000).toISOString();
  const f=fixture({expiry:device=>mixed&&device===9?undefined:at});
  await f.executor.execute(f.context);
  const registration=f.commands.find(c=>c.text.startsWith('INSERT INTO public.registrations'))!;
  assert.deepEqual(registration.values,[7,null,at,mixed]);assert.match(registration.text,/\$2,NULL,NULL/);
  const logins=f.commands.filter(c=>c.text.startsWith('INSERT INTO public.hotspot_logins'));
  assert.equal(logins[0].values[9],at);assert.match(logins[0].text,/\$6,NULL,\$10::timestamptz/);
  assert.equal(logins[1].values[5],false);assert.equal(logins[1].values.length,mixed?9:10);
  const metadata=JSON.parse(String(f.commands.find(c=>c.text.startsWith('INSERT INTO public.admin_audit_log'))!.values[2]));
  assert.equal(metadata.accessTimeSource,mixed?'mixed_router_expiry_and_fallback':'router_expiry_marker');assert.equal(metadata.accessDurationHours,null);
  assert.equal(f.commands.at(-1)?.text,'COMMIT');assert.equal(f.counts().accountReads,mixed?3:4);
});
for(const value of ['invalid','2026-02-30T00:00:00.000Z','2000-01-01T00:00:00.000Z']) test('DB import: invalid or expired marker prevents guest inserts / '+value,async()=>{
  const f=fixture({expiry:()=>value});
  await assert.rejects(f.executor.execute(f.context),value.startsWith('2000')?/ROUTER_IMPORT_ACCESS_EXPIRED/:/ROUTER_IMPORT_EXPIRY_INVALID/);
  assert.equal(f.commands.some(c=>c.text.startsWith('INSERT')),false);
  assert.equal(f.commands.at(-1)?.text,'ROLLBACK');assert.deepEqual(f.releases,[true]);
});
test('DB import: changed marker on final read rolls back inserted records',async()=>{
  const at=Date.now()+172800000;
  const f=fixture({expiry:(_device,read)=>new Date(at+(read>2?86400000:0)).toISOString()});
  await assert.rejects(f.executor.execute(f.context),/ROUTER_IMPORT_PLAN_CHANGED/);
  assert.equal(f.commands.filter(c=>c.text.startsWith('INSERT INTO public.hotspot_logins')).length,2);
  assert.equal(f.commands.some(c=>c.text==='COMMIT'||c.text.startsWith('INSERT INTO public.admin_audit_log')),false);assert.equal(f.commands.at(-1)?.text,'ROLLBACK');
});
test('DB import: idle constructor; preserves unknown guest data and applies explicit 24-hour fallback', async () => {
  const f = fixture();
  assert.deepEqual(f.counts(), { connections: 0, snapshots: 0, accountReads: 0 });
  assert.deepEqual(await f.executor.execute(f.context), { registrationId: 7, deviceIds: [8, 9], databaseChanged: true, routerChanged: false });
  const registration = f.commands.find(command => /^INSERT INTO public.registrations/.test(command.text));
  assert.ok(registration);
  assert.deepEqual(registration.values, [7, null]);
  assert.match(registration.text, /'router_import','verified',NULL,NULL,NULL,\$2,24,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP \+ interval '24 hours'/);
  const devices = f.commands.filter(command => /^INSERT INTO public.registration_devices/.test(command.text));
  assert.deepEqual(devices.map(command => command.values), [[8, 7, null, 'active'], [9, 7, null, 'cancelled']]);
  const logins = f.commands.filter(command => /^INSERT INTO public.hotspot_logins/.test(command.text));
  assert.equal(logins.length, 2);
  assert.equal(logins[0].values[5], true); assert.equal(logins[1].values[5], false);
  for (const command of logins) {
    assert.match(command.text, /'router_import',\$6,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP \+ interval '24 hours'/);
    assert.deepEqual(command.values.slice(6), ['TEST_CIPHERTEXT', 'TEST_IV', 'TEST_TAG']);
  }
  const audit = f.commands.find(command => /^INSERT INTO public.admin_audit_log/.test(command.text));
  assert.ok(audit);
  const metadata = JSON.parse(String(audit.values[2]));
  assert.equal(metadata.expiryUnknown, false);
  assert.equal(metadata.accessTimeSource, 'import_time_fallback');
  assert.equal(metadata.accessDurationHours, 24);
  assert.equal(metadata.routerChanged, false);
  assert.equal(JSON.stringify(metadata).includes('TEST_CIPHERTEXT'), false);
  assert.equal(JSON.stringify(metadata).includes('TEST_IV'), false);
  assert.equal(JSON.stringify(metadata).includes('TEST_TAG'), false);
  assert.equal(f.commands.at(-1)?.text, 'COMMIT');
  assert.ok(!f.commands.some(command => command.text === 'ROLLBACK'));
  assert.deepEqual(f.releases, [false]);
  assert.deepEqual(f.counts(), { connections: 1, snapshots: 2, accountReads: 2 });
});

for (const [options, code] of [
  [{ approvalMissing: true }, 'ROUTER_IMPORT_APPROVAL_INVALID'],
  [{ existing: true }, 'ROUTER_IMPORT_TARGET_EXISTS'],
  [{ locked: true }, 'ROUTER_IMPORT_LOCK_BUSY'],
  [{ lowSequence: true }, 'ROUTER_IMPORT_ID_OUTSIDE_ALLOCATED_RANGE']
] as const) test('DB import: rejects before guest writes / ' + code, async () => {
  const f = fixture(options);
  await assert.rejects(f.executor.execute(f.context), error => error instanceof Error && error.message === code);
  assert.ok(!f.commands.some(command => /^INSERT/.test(command.text)));
  assert.equal(f.counts().accountReads, 0);
  assert.ok(f.commands.some(command => command.text === 'ROLLBACK'));
  assert.deepEqual(f.releases, [true]);
});

for (const failAt of ['device', 'login', 'audit', 'commit'] as const) test('DB import: requests rollback and never reports success / ' + failAt, async () => {
  const f = fixture({ failAt });
  await assert.rejects(f.executor.execute(f.context), error => error instanceof Error && error.message === (failAt === 'audit' ? 'ROUTER_IMPORT_AUDIT_UNCONFIRMED' : 'ROUTER_IMPORT_UNCONFIRMED'));
  assert.equal(f.commands.at(-1)?.text, 'ROLLBACK');
  assert.deepEqual(f.releases, [true]);
});

test('DB import: router identity change after inserts requests rollback before commit', async () => {
  const f = fixture({ changedRouter: true });
  await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_PLAN_CHANGED/);
  assert.ok(f.commands.some(command => /^INSERT INTO public.hotspot_logins/.test(command.text)));
  assert.ok(!f.commands.some(command => command.text === 'COMMIT'));
  assert.equal(f.commands.at(-1)?.text, 'ROLLBACK');
});
test('DB import: foreign ownership and pre-aborted calls acquire no connection', async () => {
  const f = fixture();
  await assert.rejects(f.executor.execute({ ...f.context, targets: [{ username: 'guest-9-8-abcdef12', routerId: '*A' }] }), /ROUTER_IMPORT_SELECTION_INVALID/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(f.executor.execute({ ...f.context, signal: abort.signal }));
  assert.deepEqual(f.counts(), { connections: 0, snapshots: 0, accountReads: 0 });
});
