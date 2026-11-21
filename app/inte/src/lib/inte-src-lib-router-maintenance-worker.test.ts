import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import test, { before } from 'node:test';
import type { Pool } from 'pg';
import { createRouterMaintenanceWorker, type MaintenanceWorkerAction as Action, type MaintenanceWorkerPlan as Plan,
  type MaintenanceWorkerContext as Context, type MaintenanceWorkerReceipt as Receipt } from '../../../prod/src/lib/prod-src-lib-router-maintenance-worker.js';

type Options = Parameters<typeof createRouterMaintenanceWorker>[0];
type Row = { id: string; actor_type: string; actor_id: string; target_type: string; target_id: string; action: string; result: string;
  metadata_json: { schemaVersion: number; state: string; confirmedAt: number; plan: Plan; claimFingerprint?: string; leaseUntil?: number; errorCode?: string; result?: unknown } };
let buildPlan: (input: Record<string, unknown>) => Plan;
before(async () => {
  const url = new URL('../../../../admin-test-artifacts/admin-prod-src-router-maintenance-plan.js', import.meta.url);
  assert.equal(createHash('sha256').update(await readFile(url)).digest('hex'), '7bf9ae47a3c7adeb1314fc3f4b58f9fd9e7aef6b74a4d43ffc0af1ef700a70b0');
  const module = await import(url.href); assert.equal(typeof module.buildMaintenancePlan, 'function'); buildPlan = module.buildMaintenancePlan;
});
function receipt(context: Context): Receipt {
  const plan = context.plan;
  return { status: 'succeeded', action: plan.action, registrationId: plan.registrationId, digest: plan.digest,
    affectedDeviceIds: plan.action === 'delete_database' ? [...plan.deviceIds] : plan.effects.map(effect => effect.deviceId),
    routerChanged: plan.action === 'restore_router', databaseChanged: true };
}
function fixture(action: Action = 'restore_router', ageMs = 20) {
  const at = Date.now() - ageMs, actor = 'worker-fixture', username = 'guest-2-24-abcdef12';
  const plan = buildPlan({ action, actor, now: at, checkedAt: at,
    database: { registrationId: 2, version: 'ab'.repeat(32), status: 'verified', revoked: false, expiresAt: at + 3600000, blockers: [],
      devices: [{ id: 24, username, routerId: '*10', expectedPresent: true, profile: 'day', credentialsAvailable: true },
        { id: 26, username: null, routerId: null, expectedPresent: false, profile: null, credentialsAvailable: false }] },
    snapshot: { users: action === 'adopt_router' ? [{ id: '*31', username }] : [], sessions: [], cookies: [] } });
  const f = {
    row: { id: '71', actor_type: 'authentik_user', actor_id: actor, target_type: 'registration', target_id: '2',
      action: 'router_maintenance_confirmed', result: 'success', metadata_json: { schemaVersion: 1, state: 'execution_pending', confirmedAt: at + 1, plan } } as Row,
    absent: false, locked: false, blocking: false, zeroClaim: false, failFinalize: false, throwNotifier: false,
    failAt: undefined as RegExp | undefined, claimChecks: 0, acquisitions: 0, checkedOut: 0,
    releases: [] as boolean[], failures: [] as string[], selected: [] as Action[], events: [] as string[], commands: [] as Array<{ text: string; values: unknown[] }>,
    lastContext: undefined as Context | undefined,
    onClaimCheck: undefined as ((count: number) => void) | undefined,
    revalidate: async (_context: Context): Promise<void> => {},
    execute: async (context: Context): Promise<Receipt> => { await context.assertClaim(); return receipt(context); }
  };
  const result = (rows: unknown[]) => ({ rows: structuredClone(rows), rowCount: rows.length });
  const scoped = (row: Row) => row.actor_type === 'authentik_user' && row.target_type === 'registration' && row.action === 'router_maintenance_confirmed';
  const matches = (row: Row, values: unknown[]) => row.id === values[0] && row.actor_id === values[2] && scoped(row) && row.metadata_json.state === 'executing' &&
    row.metadata_json.claimFingerprint === values[1] && isDeepStrictEqual(row.metadata_json.plan, JSON.parse(String(values[3]))) && (row.metadata_json.leaseUntil ?? 0) > Date.now();
  const pool = { async connect() {
    f.acquisitions++; f.checkedOut++; let draft: Row | null = null, released = false;
    return { release(discard = false) { assert.equal(released, false); released = true; f.checkedOut--; f.releases.push(discard); },
      async query(command: { text: string; values: unknown[]; query_timeout: number }) {
        const { text, values } = command; f.commands.push(structuredClone({ text, values })); assert.equal(command.query_timeout, 12000);
        if (f.failAt?.test(text)) throw new Error('PRIVATE_WORKER_DATABASE_FAILURE');
        if (text === 'BEGIN') { draft = structuredClone(f.row); return result([]); }
        if (text === 'COMMIT') { assert.ok(draft); f.row = draft; draft = null; return result([]); }
        if (text === 'ROLLBACK') { draft = null; return result([]); }
        if (text.startsWith('SET LOCAL ')) { assert.ok(draft); assert.ok(["SET LOCAL lock_timeout='3s'", "SET LOCAL statement_timeout='12s'"].includes(text)); return result([]); }
        const row = draft ?? f.row, data = row.metadata_json;
        if (text.includes("'state',CASE WHEN")) {
          if (f.absent || !scoped(row) || data.schemaVersion !== 1) return result([]);
          if (data.state === 'execution_pending' && data.plan.expiresAt <= Date.now()) { data.state = 'expired'; data.errorCode = 'MAINTENANCE_PLAN_EXPIRED'; return result([{ id: row.id }]); }
          if (data.state === 'executing' && (data.leaseUntil ?? 0) <= Date.now()) { data.state = 'needs_review'; data.errorCode = 'MAINTENANCE_WORKER_INTERRUPTED'; return result([{ id: row.id }]); }
          return result([]);
        }
        if (text.startsWith('SELECT a.id::text')) {
          assert.ok(draft); assert.match(text, /FOR UPDATE OF a SKIP LOCKED/); assert.match(text, /a.result='success'/);
          return result(!f.absent && !f.blocking && scoped(row) && row.result === 'success' && data.schemaVersion === 1 && data.state === 'execution_pending' && data.plan.expiresAt > Date.now() ? [row] : []);
        }
        if (text.startsWith('SELECT pg_try_advisory_xact_lock')) { assert.ok(draft); return result([{ locked: !f.locked }]); }
        if (text.startsWith('SELECT 1 FROM public.admin_audit_log')) { assert.ok(draft); return result(f.blocking ? [{ present: 1 }] : []); }
        if (text.includes("'errorCode','MAINTENANCE_WORKER_PLAN_INVALID'")) { assert.ok(draft); data.state = 'needs_review'; data.errorCode = 'MAINTENANCE_WORKER_PLAN_INVALID'; return result([]); }
        if (text.includes("'state','executing','claimFingerprint'")) {
          assert.ok(draft);
          if (f.zeroClaim || data.state !== 'execution_pending' || row.id !== values[0] || row.actor_id !== values[2] || !isDeepStrictEqual(data.plan, JSON.parse(String(values[3])))) return result([]);
          data.state = 'executing'; data.claimFingerprint = String(values[1]); data.leaseUntil = Date.now() + 120000; f.events.push('claim'); return result([{ id: row.id }]);
        }
        if (text.startsWith('SELECT id FROM public.admin_audit_log')) {
          f.onClaimCheck?.(++f.claimChecks);
          return result(matches(f.row, values) && f.row.result === 'success' ? [{ id: f.row.id }] : []);
        }
        if (text.includes("'state',$5::text")) {
          if (f.failFinalize) throw new Error('PRIVATE_WORKER_FINALIZE_FAILURE');
          if (!matches(row, values)) return result([]);
          data.state = String(values[4]); data.result = JSON.parse(String(values[5])); data.errorCode = values[6] === null ? undefined : String(values[6]); f.events.push('finalize'); return result([{ id: row.id }]);
        }
        assert.fail('Unexpected worker SQL: ' + text);
      }
    };
  } } as unknown as Pick<Pool, 'connect'>;
  const executors = Object.fromEntries((['adopt_router', 'restore_router', 'delete_database'] as const).map(name => [name, async (context: Context) => {
    f.selected.push(name); f.events.push('execute'); f.lastContext = context; assert.equal(f.checkedOut, 0); return f.execute(context);
  }])) as Options['executors'];
  const options: Options = { pool, enabled: true, executors,
    revalidate: async context => { f.events.push('revalidate'); assert.equal(f.checkedOut, 0); await f.revalidate(context); },
    onFailure: phase => { f.failures.push(phase); if (f.throwNotifier) throw new Error('PRIVATE_NOTIFIER_FAILURE'); } };
  return Object.assign(f, { options, worker: (overrides: Partial<Options> = {}) => createRouterMaintenanceWorker({ ...options, ...overrides }) });
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) test('Maintenance worker: original planner reaches one guarded executor and durable success / ' + action, async () => {
  const f = fixture(action), worker = f.worker(); assert.equal(f.acquisitions, 0);
  assert.equal(await worker.runOnce(), true); assert.deepEqual(f.selected, [action]); assert.deepEqual(f.events, ['claim', 'revalidate', 'execute', 'finalize']);
  assert.equal(f.row.metadata_json.state, 'succeeded'); assert.equal(f.checkedOut, 0); assert.deepEqual(f.failures, []);
  assert.ok(f.lastContext && Object.isFrozen(f.lastContext) && Object.isFrozen(f.lastContext.plan) && Object.isFrozen(f.lastContext.plan.effects));
  assert.equal(await worker.runOnce(), false); assert.equal(f.selected.length, 1); await worker.stop();
});
for (const enabled of [false, undefined]) test('Maintenance worker: no explicit enable means no SQL / ' + String(enabled), async () => {
  const f = fixture(), worker = f.worker({ enabled }); assert.equal(await worker.runOnce(), false); assert.equal(f.acquisitions, 0); await worker.stop();
});
for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) test('Maintenance worker: every executor is mandatory / ' + action, () => {
  const f = fixture(); assert.throws(() => f.worker({ executors: { ...f.options.executors, [action]: undefined } as unknown as Options['executors'] }), /MAINTENANCE_WORKER_CONFIGURATION_INVALID/);
});
for (const kind of ['absent', 'preview', 'failed-result']) test('Maintenance worker: absent or unconfirmed work never executes / ' + kind, async () => {
  const f = fixture(); if (kind === 'absent') f.absent = true; else if (kind === 'preview') f.row.action = 'router_maintenance_preview'; else f.row.result = 'failure';
  const worker = f.worker(); assert.equal(await worker.runOnce(), false); assert.equal(f.selected.length, 0); assert.equal(f.checkedOut, 0); await worker.stop();
});
test('Maintenance worker: held registration lock preserves pending work until a later explicit run', async () => {
  const f = fixture(), worker = f.worker(); f.locked = true; assert.equal(await worker.runOnce(), false); assert.equal(f.row.metadata_json.state, 'execution_pending'); assert.equal(f.selected.length, 0);
  f.locked = false; assert.equal(await worker.runOnce(), true); assert.equal(f.row.metadata_json.state, 'succeeded'); await worker.stop();
});
test('Maintenance worker: unsuccessful conditional claim never dispatches an executor', async () => {
  const f = fixture(); f.zeroClaim = true; const worker = f.worker(); assert.equal(await worker.runOnce(), false); assert.equal(f.row.metadata_json.state, 'execution_pending'); assert.equal(f.selected.length, 0); await worker.stop();
});
for (const kind of ['digest', 'actor', 'target', 'text', 'duplicate-device', 'effect-owner', 'effect-kind', 'confirmation-time']) test('Maintenance worker: malformed approved plans go to review before execution / ' + kind, async () => {
  const f = fixture(), data = f.row.metadata_json, plan = data.plan;
  if (kind === 'digest') data.plan = { ...plan, digest: 'cd'.repeat(32) };
  if (kind === 'actor') f.row.actor_id = 'another-actor';
  if (kind === 'target') f.row.target_id = '3';
  if (kind === 'text') data.plan = { ...plan, confirmationText: plan.confirmationText + '!' };
  if (kind === 'duplicate-device') data.plan = { ...plan, deviceIds: [24, 24] };
  if (kind === 'effect-owner') data.plan = { ...plan, effects: plan.effects.map(effect => ({ ...effect, username: 'guest-3-24-abcdef12' })) };
  if (kind === 'effect-kind') data.plan = { ...plan, effects: plan.effects.map(effect => ({ ...effect, effect: 'update_database_reference' as const })) };
  if (kind === 'confirmation-time') data.confirmedAt = plan.createdAt - 1;
  const worker = f.worker(); assert.equal(await worker.runOnce(), true); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.equal(f.row.metadata_json.errorCode, 'MAINTENANCE_WORKER_PLAN_INVALID');
  assert.equal(f.selected.length, 0); assert.equal(await worker.runOnce(), false); await worker.stop();
});
for (const kind of ['action', 'registration', 'digest', 'foreign-device', 'duplicate-device', 'missing-device', 'router-change', 'database-change', 'status', 'null']) test('Maintenance worker: invalid execution receipts never become success / ' + kind, async () => {
  const f = fixture();
  f.execute = async context => {
    const value = receipt(context);
    if (kind === 'null') return null as unknown as Receipt;
    return { ...value,
      ...(kind === 'action' ? { action: 'delete_database' as const } : {}), ...(kind === 'registration' ? { registrationId: 3 } : {}),
      ...(kind === 'digest' ? { digest: 'cd'.repeat(32) } : {}), ...(kind === 'foreign-device' ? { affectedDeviceIds: [999] } : {}),
      ...(kind === 'duplicate-device' ? { affectedDeviceIds: [24, 24] } : {}), ...(kind === 'missing-device' ? { affectedDeviceIds: [] } : {}),
      ...(kind === 'router-change' ? { routerChanged: false } : {}), ...(kind === 'database-change' ? { databaseChanged: false } : {}),
      ...(kind === 'status' ? { status: 'unknown' as Receipt['status'] } : {}) };
  };
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.deepEqual(f.failures, ['execute']);
  await worker.runOnce(); assert.equal(f.selected.length, 1); assert.equal(f.checkedOut, 0); await worker.stop();
});
test('Maintenance worker: explicit partial outcome stays in review without automatic replay', async () => {
  const f = fixture(); f.execute = async context => ({ ...receipt(context), status: 'needs_review', affectedDeviceIds: [], routerChanged: null, databaseChanged: null });
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.equal(f.row.metadata_json.errorCode, 'MAINTENANCE_EXECUTION_UNCONFIRMED');
  assert.equal(await worker.runOnce(), false); assert.equal(f.selected.length, 1); await worker.stop();
});
for (const state of ['execution_pending', 'executing']) test('Maintenance worker: stale work is retired instead of repeated / ' + state, async () => {
  const f = fixture('restore_router', state === 'execution_pending' ? 120020 : 20); f.row.metadata_json.state = state;
  if (state === 'executing') f.row.metadata_json.leaseUntil = Date.now() - 1;
  const worker = f.worker(); assert.equal(await worker.runOnce(), true); assert.equal(f.row.metadata_json.state, state === 'executing' ? 'needs_review' : 'expired');
  assert.equal(f.row.metadata_json.errorCode, state === 'executing' ? 'MAINTENANCE_WORKER_INTERRUPTED' : 'MAINTENANCE_PLAN_EXPIRED'); assert.equal(f.selected.length, 0); await worker.stop();
});
test('Maintenance worker: another live execution is not taken over', async () => {
  const f = fixture(); f.row.metadata_json.state = 'executing'; f.row.metadata_json.leaseUntil = Date.now() + 60000;
  const worker = f.worker(); assert.equal(await worker.runOnce(), false); assert.equal(f.row.metadata_json.state, 'executing'); assert.equal(f.selected.length, 0); await worker.stop();
});
for (const stage of ['before-revalidate', 'after-revalidate', 'during-execute']) test('Maintenance worker: lost ownership cannot dispatch or finalize another claim / ' + stage, async () => {
  const f = fixture(); const steal = () => { f.row.metadata_json.claimFingerprint = 'cd'.repeat(32); };
  if (stage === 'before-revalidate') f.onClaimCheck = count => { if (count === 1) steal(); };
  if (stage === 'after-revalidate') f.revalidate = async () => { steal(); };
  if (stage === 'during-execute') f.execute = async context => { steal(); await context.assertClaim(); return receipt(context); };
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.selected.length, stage === 'during-execute' ? 1 : 0);
  assert.equal(f.row.metadata_json.state, 'executing'); assert.equal(f.row.metadata_json.claimFingerprint, 'cd'.repeat(32)); assert.deepEqual(f.failures, ['execute', 'finalize']); await worker.stop();
});
for (const stage of ['revalidate', 'execute']) test('Maintenance worker: exceptions become review and expose only failure phase / ' + stage, async () => {
  const f = fixture(); if (stage === 'revalidate') f.revalidate = async () => { throw new Error('PRIVATE_REVALIDATION'); }; else f.execute = async () => { throw new Error('PRIVATE_EXECUTION'); };
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.deepEqual(f.failures, ['execute']);
  assert.equal(f.selected.length, stage === 'revalidate' ? 0 : 1); assert.equal(f.checkedOut, 0); await worker.stop();
});
test('Maintenance worker: failed final save remains unconfirmed and is not executed twice', async () => {
  const f = fixture(); f.failFinalize = true; const worker = f.worker(); await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'executing'); assert.deepEqual(f.failures, ['finalize']);
  assert.equal(await worker.runOnce(), false); f.row.metadata_json.leaseUntil = Date.now() - 1; await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.equal(f.selected.length, 1); assert.equal(f.checkedOut, 0); await worker.stop();
});
test('Maintenance worker: database error during claim phase never executes and discards client', async () => {
  const f = fixture(); f.failAt = /^UPDATE /; const worker = f.worker(); assert.equal(await worker.runOnce(), false); assert.deepEqual(f.failures, ['claim']); assert.equal(f.selected.length, 0); assert.deepEqual(f.releases, [true]); await worker.stop();
});
test('Maintenance worker: throwing failure callback cannot prevent the review receipt', async () => {
  const f = fixture(); f.throwNotifier = true; f.execute = async () => { throw new Error('PRIVATE_EXECUTION'); };
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.row.metadata_json.state, 'needs_review'); assert.deepEqual(f.failures, ['execute']); await worker.stop();
});
test('Maintenance worker: concurrent runOnce calls coalesce without holding a client during execution', { timeout: 5000 }, async () => {
  const f = fixture(); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  f.execute = async context => { entered(); await gate; return receipt(context); };
  const worker = f.worker(), first = worker.runOnce(), second = worker.runOnce(); assert.equal(first, second);
  await started; assert.equal(f.checkedOut, 0); assert.equal(f.selected.length, 1); release(); await first;
  assert.equal(f.row.metadata_json.state, 'succeeded'); await worker.stop();
});
test('Maintenance worker: stop aborts active execution, waits for settlement and blocks later runs', { timeout: 5000 }, async () => {
  const f = fixture(); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  f.execute = async context => { entered(); await gate; return receipt(context); };
  const worker = f.worker(), running = worker.runOnce(); await started;
  let done = false; const stopped = worker.stop().then(() => { done = true; }); await flush();
  assert.equal(done, false); assert.equal(f.lastContext?.signal.aborted, true); assert.equal(f.checkedOut, 0);
  release(); await running; await stopped; assert.equal(f.row.metadata_json.state, 'needs_review');
  const count = f.commands.length; assert.equal(await worker.runOnce(), false); assert.equal(f.commands.length, count);
});

test('Maintenance worker: revalidation callback is mandatory', () => {
  const f = fixture(); assert.throws(() => f.worker({ revalidate: undefined as unknown as Options['revalidate'] }), /MAINTENANCE_WORKER_CONFIGURATION_INVALID/);
});
test('Maintenance worker: failed claim commit rolls back before any executor is dispatched', async () => {
  const f = fixture(); f.failAt = /^COMMIT$/; const worker = f.worker();
  assert.equal(await worker.runOnce(), false); assert.equal(f.row.metadata_json.state, 'execution_pending'); assert.equal(f.selected.length, 0);
  assert.deepEqual(f.failures, ['claim']); assert.equal(f.commands.at(-1)?.text, 'ROLLBACK'); assert.equal(f.releases.at(-1), true); assert.equal(f.checkedOut, 0); await worker.stop();
});
