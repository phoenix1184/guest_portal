import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PoolClient, QueryConfig } from 'pg';
import { createRouterImportWorker } from '../../../prod/src/lib/prod-src-lib-router-import-worker.js';

type Options = Parameters<typeof createRouterImportWorker>[0];
type Context = Parameters<Options['execute']>[0];
type Receipt = Awaited<ReturnType<Options['execute']>>;
function fixture(t: TestContext, enabled = true) {
  const at = Date.now();
  const plan = { version: 1, actor: 'admin-test-1', registrationId: 701, targets: [{ username: 'guest-701-801-abcdef12', routerId: '*A1' }, { username: 'guest-701-802-abcdef13', routerId: '*A2' }], createdAt: at - 10, expiresAt: at + 60000, confirmationText: 'Registrierung #701 aus 2 Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben und der ursprüngliche Zugangsbeginn bleiben unbekannt. Gültige Endzeit-Marker gp-expiry-v1 werden unverändert übernommen. Nur ohne Endzeit-Marker gelten 24 Stunden ab Importzeitpunkt mit anschliessender Ablaufbereinigung. Abgelaufene oder widersprüchliche Endzeitangaben brechen den Import ab. Freigeschaltete Routerkonten werden als aktive Zugänge übernommen; gesperrte bleiben gesperrt.', digest: '' };
  plan.digest = createHash('sha256').update(JSON.stringify([plan.version,plan.actor,plan.registrationId,plan.targets,plan.createdAt,plan.expiresAt,plan.confirmationText])).digest('hex');
  const receipt: Receipt = { registrationId: 701, deviceIds: [801,802], databaseChanged: true, routerChanged: false };
  const state = { row: { id: '41', actor_id: plan.actor, target_id: '701', action: 'router_import_confirmed', result: 'success', metadata_json: { schemaVersion: 1, requestId: '11111111-1111-4111-8111-111111111111', state: 'execution_pending', plan, confirmedAt: at - 5, claimFingerprint: '', leaseUntil: 0, errorCode: null as string | null, result: null as unknown } },
    live: 0, connects: 0, releases: 0, executed: [] as Context[], sql: [] as string[], failures: [] as string[], locked: true, blocked: false, saveClaim: true, saveFinal: true, commitError: false, executeError: false, throwCallback: false, checks: 0, loseCheck: 0, receipt, executeHook: async (_context: Context): Promise<void> => {} };
  let before = structuredClone(state.row);
  function owned(values: unknown[]) { return state.row.id === values[0] && state.row.actor_id === values[2] && state.row.metadata_json.state === 'executing' && state.row.metadata_json.claimFingerprint === values[1] && JSON.stringify(state.row.metadata_json.plan) === values[3] && state.row.metadata_json.leaseUntil > Date.now(); }
  const client = {
    release() { state.live--; state.releases++; },
    async query(config: QueryConfig) {
      const text = config.text.trim(), values = config.values ?? []; state.sql.push(text);
      const result = (rows: unknown[]) => ({ rows });
      if (text === 'BEGIN') { before = structuredClone(state.row); return result([]); }
      if (text.startsWith('SET LOCAL')) return result([]);
      if (text === 'COMMIT') { if (state.commitError) throw new Error('PRIVATE_COMMIT_ERROR'); return result([]); }
      if (text === 'ROLLBACK') { state.row = before; return result([]); }
      if (text.startsWith('WITH stale AS')) {
        const data = state.row.metadata_json;
        if (state.row.action !== 'router_import_confirmed') return result([]);
        if (data.state === 'executing' && data.leaseUntil <= Date.now()) { data.state = 'needs_review'; return result([{ id: state.row.id }]); }
        if (data.state === 'execution_pending' && data.plan.expiresAt <= Date.now()) { data.state = 'expired'; return result([{ id: state.row.id }]); }
        return result([]);
      }
      if (text.startsWith('SELECT a.id::text')) return result(state.row.action === 'router_import_confirmed' && state.row.result === 'success' && state.row.metadata_json.state === 'execution_pending' && state.row.metadata_json.plan.expiresAt > Date.now() && !state.blocked ? [structuredClone(state.row)] : []);
      if (text.includes('pg_try_advisory_xact_lock')) return result([{ locked: state.locked }]);
      if (text.startsWith('SELECT 1 FROM public.admin_audit_log')) return result(state.blocked ? [{}] : []);
      if (text.includes("'ROUTER_IMPORT_WORKER_PLAN_INVALID'")) { state.row.metadata_json.state = 'needs_review'; state.row.metadata_json.errorCode = 'ROUTER_IMPORT_WORKER_PLAN_INVALID'; return result([{ id: state.row.id }]); }
      if (text.includes("'claimFingerprint',$2::text")) {
        if (!state.saveClaim || state.row.metadata_json.state !== 'execution_pending' || state.row.id !== values[0] || state.row.actor_id !== values[2] || JSON.stringify(state.row.metadata_json.plan) !== values[3]) return result([]);
        state.row.metadata_json.state = 'executing'; state.row.metadata_json.claimFingerprint = String(values[1]); state.row.metadata_json.leaseUntil = Math.min(state.row.metadata_json.plan.expiresAt, Date.now() + 120000);
        return result([{ id: state.row.id }]);
      }
      if (text.startsWith('SELECT id FROM public.admin_audit_log')) {
        state.checks++; if (state.loseCheck === state.checks) state.row.metadata_json.claimFingerprint = 'another-worker';
        return result(owned(values) ? [{ id: state.row.id }] : []);
      }
      if (text.includes("'result',$6::jsonb")) {
        if (!state.saveFinal || !owned(values)) return result([]);
        state.row.metadata_json.state = String(values[4]); state.row.metadata_json.result = JSON.parse(String(values[5])); state.row.metadata_json.errorCode = values[6] as string | null;
        return result([{ id: state.row.id }]);
      }
      throw new Error('UNEXPECTED_TEST_SQL: ' + text);
    }
  };
  const pool = { async connect() { state.live++; state.connects++; return client as unknown as PoolClient; } };
  const execute: Options['execute'] = async context => {
    assert.equal(state.live, 0, 'claim connection is released before executor dispatch');
    assert.equal(state.row.metadata_json.state, 'executing'); assert.ok(Object.isFrozen(context));
    state.executed.push(context); await state.executeHook(context);
    if (state.executeError) throw new Error('PRIVATE_EXECUTOR_ERROR'); return state.receipt;
  };
  const worker = createRouterImportWorker({ pool, execute, enabled, onFailure: phase => { state.failures.push(phase); if (state.throwCallback) throw new Error('PRIVATE_CALLBACK_ERROR'); } });
  t.after(() => { assert.equal(state.live, 0); assert.equal(state.connects, state.releases); assert.equal(state.sql.some(sql => /^(INSERT INTO|UPDATE|DELETE FROM)\s+public\.(registrations|registration_devices|hotspot_logins)\b/i.test(sql)), false); });
  return { state, worker, pool, execute };
}

test('Import worker: idle construction; confirmed work dispatches once and stores success', async t => {
  const f = fixture(t); assert.equal(f.state.connects, 0); assert.equal(await f.worker.runOnce(), true);
  assert.equal(f.state.executed.length, 1); assert.equal(f.state.row.metadata_json.state, 'succeeded');
  assert.deepEqual(f.state.row.metadata_json.result, { confirmedAffectedDevices: 2, routerChanged: false, databaseChanged: true });
  assert.equal(f.state.executed[0].approvalId, '41'); assert.equal(f.state.executed[0].digest, f.state.row.metadata_json.plan.digest);
  assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 1); assert.deepEqual(f.state.failures, []);
});

test('Import worker: false and omitted enable flags perform no SQL', async t => {
  const f = fixture(t, false); assert.equal(await f.worker.runOnce(), false);
  const disabled = createRouterImportWorker({ pool: f.pool, execute: f.execute });
  assert.equal(await disabled.runOnce(), false); assert.equal(f.state.connects, 0);
});

for (const mode of ['preview','failed-result','absent']) test('Import worker: no unconfirmed dispatch / ' + mode, async t => {
  const f = fixture(t);
  if (mode === 'preview') f.state.row.action = 'router_import_preview';
  if (mode === 'failed-result') f.state.row.result = 'failure';
  if (mode === 'absent') f.state.row.metadata_json.state = 'cancelled';
  assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 0);
});

for (const mode of ['digest','actor','target','text','legacy-text','fallback-text','request-id','duplicate-device','confirmation-time']) test('Import worker: malformed approval is reviewed before execution / ' + mode, async t => {
  const f = fixture(t), data = f.state.row.metadata_json;
  if (mode === 'digest') data.plan.digest = '0'.repeat(64);
  if (mode === 'actor') data.plan.actor = 'admin-other';
  if (mode === 'target') f.state.row.target_id = '702';
  if (mode === 'text') data.plan.confirmationText = 'different';
  if (mode === 'legacy-text') {
    const plan=data.plan;
    plan.confirmationText='Registrierung #701 aus 2 Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben, Zugangsbeginn und Ablaufzeit bleiben unbekannt.';
    plan.digest=createHash('sha256').update(JSON.stringify([plan.version,plan.actor,plan.registrationId,plan.targets,plan.createdAt,plan.expiresAt,plan.confirmationText])).digest('hex');
  }
  if (mode === 'fallback-text') {
    const plan=data.plan;
    plan.confirmationText='Registrierung #701 aus 2 Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben bleiben unbekannt. Für diesen Import sind Zugangsbeginn und Ablaufzeit unbekannt: Es gelten 24 Stunden ab Importzeitpunkt mit anschliessender Ablaufbereinigung. Freigeschaltete Routerkonten werden als aktive Zugänge übernommen; gesperrte bleiben gesperrt.';
    plan.digest=createHash('sha256').update(JSON.stringify([plan.version,plan.actor,plan.registrationId,plan.targets,plan.createdAt,plan.expiresAt,plan.confirmationText])).digest('hex');
  }
  if (mode === 'request-id') data.requestId = 'invalid';
  if (mode === 'duplicate-device') data.plan.targets[1].username = 'guest-701-801-abcdef14';
  if (mode === 'confirmation-time') data.confirmedAt = data.plan.expiresAt;
  assert.equal(await f.worker.runOnce(), true); assert.equal(f.state.executed.length, 0); assert.equal(f.state.row.metadata_json.state, 'needs_review');
});

for (const mode of ['locked','blocked','claim-not-saved','commit-failure']) test('Import worker: unsuccessful claim never dispatches / ' + mode, async t => {
  const f = fixture(t);
  if (mode === 'locked') f.state.locked = false;
  if (mode === 'blocked') f.state.blocked = true;
  if (mode === 'claim-not-saved') f.state.saveClaim = false;
  if (mode === 'commit-failure') f.state.commitError = true;
  assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 0); assert.equal(f.state.row.metadata_json.state, 'execution_pending');
  if (mode === 'commit-failure') { assert.ok(f.state.sql.includes('ROLLBACK')); assert.deepEqual(f.state.failures, ['claim']); }
});

for (const mode of ['pending','interrupted','live-execution']) test('Import worker: expiry and existing execution never cause replay / ' + mode, async t => {
  const f = fixture(t), data = f.state.row.metadata_json;
  if (mode === 'pending') data.plan.expiresAt = Date.now() - 1;
  else { data.state = 'executing'; data.leaseUntil = Date.now() + (mode === 'interrupted' ? -1 : 60000); }
  assert.equal(await f.worker.runOnce(), mode !== 'live-execution'); assert.equal(f.state.executed.length, 0);
  assert.equal(data.state, mode === 'pending' ? 'expired' : mode === 'interrupted' ? 'needs_review' : 'executing');
});

for (const mode of ['registration','devices','database-change','router-change','exception']) test('Import worker: invalid or uncertain receipt is reviewed without replay / ' + mode, async t => {
  const f = fixture(t);
  if (mode === 'registration') f.state.receipt.registrationId = 702;
  if (mode === 'devices') f.state.receipt.deviceIds = [801,801];
  if (mode === 'database-change') Object.assign(f.state.receipt, { databaseChanged: false });
  if (mode === 'router-change') Object.assign(f.state.receipt, { routerChanged: true });
  if (mode === 'exception') { f.state.executeError = true; f.state.throwCallback = true; }
  assert.equal(await f.worker.runOnce(), true); assert.equal(f.state.row.metadata_json.state, 'needs_review');
  assert.equal(f.state.row.metadata_json.errorCode, 'ROUTER_IMPORT_EXECUTION_UNCONFIRMED');
  assert.equal(JSON.stringify(f.state.row).includes('PRIVATE_'), false);
  assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 1);
});

for (const check of [1,2]) test('Import worker: lost claim cannot finalize another worker’s job / check ' + check, async t => {
  const f = fixture(t); f.state.loseCheck = check;
  assert.equal(await f.worker.runOnce(), true); assert.equal(f.state.executed.length, check === 1 ? 0 : 1);
  assert.equal(f.state.row.metadata_json.state, 'executing'); assert.ok(f.state.failures.includes('finalize'));
});

test('Import worker: failed final save never replays a completed executor', async t => {
  const f = fixture(t); f.state.saveFinal = false;
  assert.equal(await f.worker.runOnce(), true); assert.equal(f.state.row.metadata_json.state, 'executing');
  assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 1); assert.deepEqual(f.state.failures, ['finalize']);
});

test('Import worker: concurrent runOnce calls coalesce into one dispatch', async t => {
  const f = fixture(t); let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), finished = new Promise<void>(resolve => { finish = resolve; });
  f.state.executeHook = async () => { enter(); await finished; };
  const first = f.worker.runOnce(), second = f.worker.runOnce(); assert.equal(first, second);
  await entered; assert.equal(f.state.executed.length, 1); finish(); await first;
  assert.equal(f.state.row.metadata_json.state, 'succeeded');
});

test('Import worker: stop aborts execution, waits for settlement and blocks future runs', async t => {
  const f = fixture(t); let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
  f.state.executeHook = async context => { enter(); await new Promise<void>(resolve => { if (context.signal.aborted) resolve(); else context.signal.addEventListener('abort', () => resolve(), { once: true }); }); context.signal.throwIfAborted(); };
  const run = f.worker.runOnce(); await entered; await f.worker.stop(); await run;
  assert.equal(f.state.row.metadata_json.state, 'needs_review'); assert.equal(await f.worker.runOnce(), false); assert.equal(f.state.executed.length, 1);
});
