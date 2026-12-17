import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import type { RouterSnapshot } from '../../../prod/src/lib/prod-src-lib-guest-revocation.js';
import { createRouterOrphanCleanup } from '../../../prod/src/lib/prod-src-lib-router-orphan-cleanup.js';
import { ROUTER_REFERENCE_INVENTORY_SQL } from '../../../prod/src/lib/prod-src-lib-router-reference-inventory.js';

const username = 'guest-2-24-abcdef12';
const actor = 'router-only-fixture';
function fixture() {
  const f = {
    owner: { access_revoked_at: null as string | null, cleanup_allowed: false },
    references: [{ registration_id: 2, device_id: 24, mikrotik_username: username,
      mikrotik_user_id: '*10', expected_presence: 'present', source_kind: 'hotspot_login',
      operation_status: null, reference_valid: true }] as Record<string, unknown>[],
    router: { users: [{ id: '*10', username }, { id: '*90', username: 'infrastructure-user' }],
      sessions: [{ id: '*20', username }], cookies: [{ id: '*30', username }] } as RouterSnapshot,
    busy: false, acquisitions: 0, snapshots: 0, commands: [] as string[], releases: [] as boolean[],
    removed: [] as string[], audits: [] as string[], failKind: null as keyof RouterSnapshot | null,
    failCompletedAudit: false
  };
  const pool = { async connect() {
    f.acquisitions++;
    return {
      release(discard = false) { f.releases.push(discard); },
      async query(command: string | { text: string; values?: unknown[] }) {
        const sql = typeof command === 'string' ? command : command.text;
        f.commands.push(sql);
        assert.doesNotMatch(sql.trim(), /^(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i);
        let rows: unknown[];
        if (sql === ROUTER_REFERENCE_INVENTORY_SQL) rows = f.references;
        else if (sql.startsWith('SELECT current_database()')) rows = [{ name: 'guest_portal_test' }];
        else if (sql.startsWith('SELECT access_revoked_at')) rows = [f.owner];
        else if (sql.startsWith('SELECT EXISTS(')) rows = [{ busy: f.busy }];
        else if (/^(BEGIN|ROLLBACK|SET LOCAL|SELECT pg_advisory_xact_lock)/.test(sql)) rows = [];
        else throw new Error('Unexpected fixture SQL: ' + sql);
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
    };
  } } as unknown as Pick<Pool, 'connect'>;
  const cleanup = createRouterOrphanCleanup({ pool, transport: {
    async snapshot() { f.snapshots++; return structuredClone(f.router); },
    async remove(kind, entry) {
      if (f.failKind === kind) throw new Error('FIXTURE_REMOVAL_FAILURE');
      assert.ok(f.router[kind].some(value => value.id === entry.id && value.username === entry.username));
      f.removed.push(kind + ':' + entry.id);
      f.router[kind] = f.router[kind].filter(value => value.id !== entry.id || value.username !== entry.username);
    }
  }, async audit(event) {
    f.audits.push(event.phase);
    if (event.phase === 'completed' && f.failCompletedAudit) throw new Error('FIXTURE_AUDIT_FAILURE');
  } });
  return { ...f, state: f, cleanup };
}
async function approved(f: ReturnType<typeof fixture>) {
  const plan = await f.cleanup.preview(actor, username);
  return { plan, actor, confirmedUsername: username, confirmedDigest: plan.digest };
}

test('Router-only: construction and preview never remove accounts or change guest data', async () => {
  const f = fixture(); assert.equal(f.state.acquisitions, 0);
  const input = await approved(f);
  assert.equal(input.plan.version, 2);
  assert.match(input.plan.databaseDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.state.removed, []); assert.deepEqual(f.state.audits, []);
  assert.ok(f.state.commands.every(sql => !/^(INSERT|UPDATE|DELETE)\b/i.test(sql.trim())));
});

test('Router-only: confirmed active account removes only its users, sessions and cookies', async () => {
  const f = fixture(), before = structuredClone([f.state.owner, f.state.references]);
  const result = await f.cleanup.execute(await approved(f));
  assert.deepEqual(result, { status: 'succeeded', removed: 3 });
  assert.deepEqual(f.state.removed, ['users:*10', 'sessions:*20', 'cookies:*30']);
  assert.deepEqual(f.state.router, { users: [{ id: '*90', username: 'infrastructure-user' }], sessions: [], cookies: [] });
  assert.deepEqual([f.state.owner, f.state.references], before);
  assert.deepEqual(f.state.audits, ['requested', 'completed']);
  assert.ok(f.state.releases.every(discard => discard === false));
});

for (const kind of ['router-id','presence','owner','foreign-owner']) test('Router-only: changed database context rejects before removal / ' + kind, async () => {
  const f = fixture(), input = await approved(f);
  if (kind === 'router-id') f.state.references[0].mikrotik_user_id = '*11';
  if (kind === 'presence') f.state.references[0].expected_presence = 'absent';
  if (kind === 'owner') f.state.owner.access_revoked_at = '2020-01-01T00:00:00Z';
  if (kind === 'foreign-owner') f.state.references[0].registration_id = 3;
  const result = await f.cleanup.execute(input);
  assert.equal(result.status, 'needs_review'); assert.equal(result.removed, 0);
  assert.deepEqual(f.state.removed, []);
});

for (const status of ['pending','running','needs_review']) test('Router-only: selected guest operation blocks before router IO / ' + status, async () => {
  const f = fixture(); f.state.references[0].operation_status = status;
  await assert.rejects(f.cleanup.preview(actor, username), /CLEANUP_OPERATION_IN_PROGRESS/);
  assert.equal(f.state.snapshots, 0); assert.deepEqual(f.state.removed, []);
});

for (const source of ['guest_access_extensions','admin_audit_log']) test('Router-only: competing work remains blocked after approval / ' + source, async () => {
  const f = fixture(), input = await approved(f); f.state.busy = true;
  const result = await f.cleanup.execute(input);
  assert.equal(result.status, 'needs_review'); assert.deepEqual(f.state.removed, []);
  assert.ok(f.state.commands.some(sql => sql.startsWith('SELECT EXISTS(') && sql.includes('public.' + source)));
});

test('Router-only: newly observed router resource invalidates the approved scope', async () => {
  const f = fixture(), input = await approved(f);
  f.state.router.sessions.push({ id: '*21', username });
  const result = await f.cleanup.execute(input);
  assert.equal(result.status, 'needs_review'); assert.deepEqual(f.state.removed, []);
});

for (const kind of ['protected','duplicate']) test('Router-only: unsafe router identity never produces a plan / ' + kind, async () => {
  const f = fixture();
  if (kind === 'protected') f.state.router.users[0].id = '*0';
  else f.state.router.users.push({ id: '*11', username });
  await assert.rejects(f.cleanup.preview(actor, username), /CLEANUP_ROUTER_IDENTITY_CONFLICT/);
  assert.deepEqual(f.state.removed, []);
});

test('Router-only: an old unbound plan is rejected before acquiring a connection', async () => {
  const f = fixture(), input = await approved(f), count = f.state.acquisitions;
  const plan = { ...input.plan, version: 1 } as unknown as typeof input.plan;
  await assert.rejects(f.cleanup.execute({ ...input, plan }), /CLEANUP_CONFIRMATION_INVALID/);
  assert.equal(f.state.acquisitions, count); assert.deepEqual(f.state.removed, []);
});

test('Router-only: a different actor cannot reuse an approved plan', async () => {
  const f = fixture(), input = await approved(f);
  await assert.rejects(f.cleanup.execute({ ...input, actor: 'another-fixture' }), /CLEANUP_CONFIRMATION_INVALID/);
  assert.deepEqual(f.state.removed, []);
});

test('Router-only: partial router removal is never reported as success', async () => {
  const f = fixture(), input = await approved(f); f.state.failKind = 'sessions';
  const result = await f.cleanup.execute(input);
  assert.equal(result.status, 'needs_review'); assert.equal(result.removed, 1);
  assert.deepEqual(f.state.removed, ['users:*10']);
  assert.equal(f.state.router.sessions.length, 1); assert.equal(f.state.router.cookies.length, 1);
});

test('Router-only: failed completion audit prevents a success receipt', async () => {
  const f = fixture(), input = await approved(f); f.state.failCompletedAudit = true;
  const result = await f.cleanup.execute(input);
  assert.equal(result.status, 'needs_review'); assert.equal(result.removed, 3);
  assert.equal(f.state.audits.at(-1), 'needs_review');
});
