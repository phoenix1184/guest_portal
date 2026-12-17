import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';

const source = readFileSync('prod/src/lib/prod-src-lib-guest-access-worker.ts', 'utf8');
const tree = ts.createSourceFile('worker.ts', source, ts.ScriptTarget.ES2022, true);
const isolated = ts.factory.updateSourceFile(tree, tree.statements.filter(node => !ts.isImportDeclaration(node)));
const javascript = ts.transpileModule(ts.createPrinter().printFile(isolated), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
type Entry = { level: string; fields: Record<string, unknown> };
type Options = { kind?: 'revoke_access' | 'delete_guest'; failure?: 'router' | 'database' | 'commit' | 'stale';
  debug?: boolean; throwDebug?: boolean; noDebug?: boolean; invalidMac?: boolean };

async function exercise(options: Options = {}) {
  const entries: Entry[] = [], queries: string[] = [];
  let commits = 0, committed = false, deleted = false;
  let devices = [
    { device_id: 11, client_mac: options.invalidMac ? 'PRIVATE_MAC_FIXTURE' : '02:00:00:00:00:11', mikrotik_username: 'guest-7-11-aaaaaaaa', mikrotik_user_id: '*1' },
    { device_id: 12, client_mac: '02:00:00:00:00:ab', mikrotik_username: 'guest-7-12-bbbbbbbb', mikrotik_user_id: '*2' },
    { device_id: 11, client_mac: '02:00:00:00:00:11', mikrotik_username: 'guest-7-11-cccccccc', mikrotik_user_id: '*3' },
    { device_id: null, client_mac: 'PRIVATE_FOREIGN_MAC', mikrotik_username: 'guest-7-99-dddddddd', mikrotik_user_id: '*4' }
  ];
  const query = async (text: string) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    queries.push(sql);
    if (sql.includes('SELECT id,registration_id FROM public.guest_access_operations'))
      return { rows: [{ id: 'fixture-operation', registration_id: 7 }], rowCount: 1 };
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (sql.includes('SELECT * FROM public.guest_access_operations'))
      return { rows: [{ attempt_count: 0, operation_type: options.kind ?? 'delete_guest', requested_by: 'fixture-admin' }], rowCount: 1 };
    if (sql.includes('FROM public.guest_access_operation_targets t'))
      return { rows: devices.map(device => ({ ...device })), rowCount: devices.length };
    if (sql.includes('SELECT id FROM public.registrations WHERE id=$1')) return { rows: [{ id: 7 }], rowCount: 1 };
    if (sql.includes('SELECT id FROM public.guest_access_operations'))
      return { rows: options.failure === 'stale' ? [] : [{ id: 'fixture-operation' }], rowCount: options.failure === 'stale' ? 0 : 1 };
    if (sql === 'COMMIT') {
      commits++;
      if (commits === 2 && options.failure === 'commit') throw new Error('PRIVATE_COMMIT_FAILURE');
      if (commits === 2) committed = true;
    }
    return { rows: [], rowCount: 1 };
  };
  const logger = {
    info: (fields: Record<string, unknown>) => entries.push({ level: 'info', fields }),
    warn: (fields: Record<string, unknown>) => entries.push({ level: 'warn', fields }),
    error: (fields: Record<string, unknown>) => entries.push({ level: 'error', fields }),
    ...(!options.noDebug ? { debug(fields: Record<string, unknown>) {
      assert.equal(committed, true, 'Device diagnostics must follow the successful final COMMIT');
      if (options.throwDebug) throw new Error('PRIVATE_LOGGER_FAILURE');
      if (options.debug !== false) entries.push({ level: 'debug', fields });
    } } : {})
  };
  const exported: { startGuestAccessWorker?: (logger: unknown, options: unknown) => Promise<unknown> } = {};
  new Script(javascript).runInNewContext({
    exports: exported, process: { env: { APP_ENV: 'test' } }, AbortSignal,
    randomUUID: () => 'fixture-claim', config: {}, expiredRegistrationQuery: '',
    fetch: () => { throw new Error('Unexpected network access'); },
    pool: { query, connect: async () => ({ query, release() {} }) },
    revokeGuestRouterAccess: async () => {
      if (options.failure === 'router') throw new Error('ROUTER_UNAVAILABLE');
    },
    deleteGuestData: async () => {
      if (options.failure === 'database') throw new Error('CROSS_REGISTRATION_REFERENCE');
      devices = []; deleted = true;
    }
  }, { timeout: 1000 });
  assert.ok(exported.startGuestAccessWorker);
  await exported.startGuestAccessWorker(logger, { once: true, testTransport: {} });
  return { entries: JSON.parse(JSON.stringify(entries)) as Entry[], queries, committed, deleted };
}

test('Cleanup MAC logging: both target queries bind device ownership to the registration', () => {
  assert.match(source, /LEFT JOIN public\.registration_devices d ON d\.id=t\.device_id\s+AND d\.registration_id=\$2/);
  assert.match(source, /LEFT JOIN public\.registration_devices d ON d\.id=t\.device_id\s+AND d\.registration_id=a\.registration_id/);
  assert.doesNotMatch(source, /r\.client_mac/);
});

for (const kind of ['revoke_access', 'delete_guest'] as const) test('Cleanup MAC logging: committed ' + kind + ' retains each device snapshot once', async () => {
  const result = await exercise({ kind });
  assert.equal(result.committed, true);
  assert.equal(result.deleted, kind === 'delete_guest');
  const details = result.entries.filter(entry => entry.level === 'debug');
  assert.deepEqual(details.map(entry => entry.fields), [11, 12].map((deviceId, index) => ({
    event: 'guest_access_cleanup_device', registrationId: 7, operationId: 'fixture-operation', deviceId,
    clientMac: index === 0 ? '02:00:00:00:00:11' : '02:00:00:00:00:AB',
    phase: 'cleanup_committed', outcome: kind === 'delete_guest' ? 'deleted' : 'revoked'
  })));
  const info = result.entries.find(entry => entry.fields.event === (kind === 'delete_guest' ? 'guest_deleted' : 'guest_access_revoked'));
  assert.equal(info?.fields.registrationId, 7);
  assert.equal(info?.fields.operationId, 'fixture-operation');
  assert.equal(JSON.stringify(result.entries.filter(entry => entry.level !== 'debug')).includes('02:00:'), false);
});

for (const failure of ['router', 'database', 'commit', 'stale'] as const) test('Cleanup MAC logging: no success diagnostic after ' + failure + ' failure', async () => {
  const result = await exercise({ failure });
  assert.equal(result.entries.some(entry => entry.level === 'debug'), false);
  assert.equal(result.entries.some(entry => ['guest_deleted', 'guest_cleanup_completed', 'guest_access_revoked'].includes(String(entry.fields.event))), false);
  assert.equal(JSON.stringify(result.entries).includes('PRIVATE_'), false);
});

test('Cleanup MAC logging: malformed MACs become null and foreign or missing devices are excluded', async () => {
  const result = await exercise({ invalidMac: true });
  const details = result.entries.filter(entry => entry.level === 'debug');
  assert.equal(details.length, 2);
  assert.equal(details[0].fields.clientMac, null);
  assert.equal(JSON.stringify(result.entries).includes('PRIVATE_'), false);
});

test('Cleanup MAC logging: info-level output never contains device MACs', async () => {
  const result = await exercise({ debug: false });
  assert.equal(result.committed, true);
  assert.equal(result.entries.some(entry => entry.level === 'debug'), false);
  assert.equal(JSON.stringify(result.entries).includes('02:00:'), false);
});

test('Cleanup MAC logging: missing or throwing debug logger does not change committed cleanup', async () => {
  for (const options of [{ noDebug: true }, { throwDebug: true }]) {
    const result = await exercise(options);
    assert.equal(result.committed, true);
    assert.equal(result.entries.some(entry => entry.fields.event === 'guest_deleted'), true);
    assert.equal(result.entries.some(entry => entry.fields.event === 'guest_access_worker_failed'), false);
  }
});

