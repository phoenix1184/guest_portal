import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouterImportStore } from '../dist/admin-prod-src-router-import-store.js';

const actor = 'admin-test-1';
const key = '11111111-1111-4111-8111-111111111111';
const otherKey = '22222222-2222-4222-8222-222222222222';
const targets = [{ id: '*A1', username: 'guest-701-801-abcdef12' }, { id: '*A2', username: 'guest-701-802-abcdef13' }];

function fixture(t, enabled = true) {
  const state = { at: Date.now(), checkedAt: Date.now(), users: structuredClone(targets), rows: [], connects: 0, releases: 0, calls: [], owner: false, collision: false, locked: true, commitError: false, jobStatus: 'succeeded' };
  state.checkedAt = state.at;
  state.reviewAudits = []; let beforeAudits = [];
  let before, nextId = 1;
  const client = {
    release() { state.releases++; },
    async query(config) {
      const text = config.text.trim(), values = config.values ?? [];
      state.calls.push({ text, values: structuredClone(values) });
      const result = rows => ({ rows });
      if (text === 'BEGIN') { before = structuredClone(state.rows); beforeAudits = structuredClone(state.reviewAudits); return result([]); }
      if (text.startsWith('SET LOCAL') || text === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY') return result([]);
      if (text.startsWith('SELECT') && text.includes('AS registration_present')) return result([state.diagnosisFacts ?? { registration_present: false, device_reference_present: false, login_reference_present: false, completion_record_present: false, matching_completion_record_present: false }]);
      if (text === 'ROLLBACK') { state.rows = before ?? state.rows; state.reviewAudits = beforeAudits; return result([]); }
      if (text === 'COMMIT') { if (state.commitError) throw new Error('fixture_commit_failure'); return result([]); }
      if (text.includes('pg_try_advisory_xact_lock')) return result([{ locked: state.locked }]);
      if (text.startsWith('SELECT id FROM public.registrations')) return result(state.owner ? [{ id: 701 }] : []);
      if (text.startsWith('SELECT status,result_json FROM public.router_reconciliation_jobs')) return result([{ status: state.jobStatus, result_json: { checking: false, state: 'differences', checkedAt: state.checkedAt, report: { rows: [], orphans: [{ users: structuredClone(state.users), sessions: [], cookies: [] }] } } }]);
      if (text.startsWith('SELECT 1 FROM public.registration_devices')) return result(state.collision ? [{}] : []);
      if (text.startsWith('SELECT a.id::text,a.actor_id')) {
        let rows = state.rows.filter(row => row.actor_id === values[0]);
        if (text.includes('a.id=$2::bigint')) rows = rows.filter(row => row.id === values[1]);
        if (text.includes("a.metadata_json->>'requestId'=$2")) rows = rows.filter(row => row.metadata_json.requestId === values[1]);
        rows.sort((a, b) => Number(b.id) - Number(a.id));
        return result(structuredClone(rows.slice(0, 1)));
      }
      if (text.startsWith('UPDATE public.admin_audit_log a') && text.includes('reviewResolution')) {
        const row = state.rows.find(value => value.id === values[0] && value.actor_id === values[1] && value.target_id === values[2] && value.action === 'router_import_confirmed' && value.metadata_json.plan.digest === values[3]);
        const metadata = row?.metadata_json;
        if (!metadata || metadata.state !== 'needs_review' || metadata.errorCode !== 'ROUTER_IMPORT_WORKER_PLAN_INVALID' || ['startedAt','claimFingerprint','leaseUntil'].some(key => Object.hasOwn(metadata, key)) || state.owner || state.collision || state.otherActive || state.conditionalCloseFailure || Object.values(state.diagnosisFacts ?? {}).some(value => value === true)) return result([]);
        metadata.state = 'cancelled'; metadata.reviewResolution = 'rejected_before_execution'; metadata.reviewClosedAt = values[6];
        return result([{ id: row.id }]);
      }
      if (text.startsWith('INSERT INTO public.admin_audit_log') && text.includes("'router_import_review_closed'")) {
        if (state.auditError) throw new Error('PRIVATE_AUDIT_FAILURE');
        const metadata = JSON.parse(values[2]);
        state.reviewAudits.push({ actor: values[0], registrationId: values[1], ...metadata });
        return result([{ id: String(nextId++) }]);
      }
      if (text.startsWith('INSERT INTO public.admin_audit_log')) {
        const row = { id: String(nextId++), actor_id: values[0], target_id: values[1], action: 'router_import_preview', metadata_json: JSON.parse(values[2]) };
        state.rows.push(row); return result([{ id: row.id }]);
      }
      if (text.startsWith('UPDATE public.admin_audit_log')) {
        const row = state.rows.find(row => row.id === values[0] && row.actor_id === values[1] && row.action === 'router_import_preview' && row.metadata_json.state === 'awaiting_confirmation' && row.metadata_json.plan.digest === values[3] && row.metadata_json.plan.expiresAt > state.at);
        if (!row) return result([]);
        row.action = 'router_import_confirmed'; row.metadata_json.state = 'execution_pending'; row.metadata_json.confirmedAt = values[2];
        return result([{ id: row.id }]);
      }
      throw new Error('UNEXPECTED_TEST_SQL: ' + text);
    }
  };
  const store = createRouterImportStore({ pool: { async connect() { state.connects++; return client; } }, executionEnabled: enabled, now: () => state.at });
  t.after(() => {
    assert.equal(state.connects, state.releases, 'every acquired connection is released');
    assert.equal(state.calls.some(call => /^(INSERT INTO|UPDATE|DELETE FROM)\s+public\.(registrations|registration_devices|hotspot_logins)\b/i.test(call.text)), false, 'approval store never writes guest data');
  });
  const preview = (requestId = key) => store.preview(actor, { requestId, registrationId: 701 });
  const approve = (job, overrides = {}, by = actor) => store.confirm(by, { id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true, ...overrides });
  return { state, store, preview, approve };
}

async function diagnosisFixture(t) {
  const f = fixture(t), job = await f.preview();
  f.state.rows[0].action = 'router_import_confirmed';
  Object.assign(f.state.rows[0].metadata_json, { state: 'needs_review', errorCode: 'ROUTER_IMPORT_WORKER_PLAN_INVALID' });
  return { ...f, job };
}

const closeReview = (f, changes = {}, by = actor) => f.store.closeRejected(by, { id: f.job.id, digest: f.job.digest, confirmed: true, ...changes });

test('Import recovery store: closure is atomic, audited and idempotent; a new import still needs a fresh preview', async t => {
  const f = await diagnosisFixture(t), closed = await closeReview(f);
  assert.equal(closed.status, 'cancelled'); assert.equal(closed.confirmed, true); assert.equal(closed.canConfirm, false);
  assert.deepEqual(await closeReview(f), closed); assert.equal(f.state.reviewAudits.length, 1);
  assert.equal(f.state.reviewAudits[0].approvalId, f.job.id); assert.equal(f.state.reviewAudits[0].guestDataChanged, false); assert.equal(f.state.reviewAudits[0].routerChanged, false);
  const update = f.state.calls.find(call => call.text.startsWith('UPDATE public.admin_audit_log a'));
  for (const guard of ['NOT EXISTS(SELECT 1 FROM public.registrations', 'NOT EXISTS(SELECT 1 FROM public.registration_devices', 'NOT EXISTS(SELECT 1 FROM public.hotspot_logins', "receipt.action='router_import_completed'", "'startedAt','claimFingerprint','leaseUntil'"]) assert.ok(update.text.includes(guard), guard);
  const next = await f.preview(otherKey); assert.notEqual(next.id, closed.id); assert.equal(next.status, 'awaiting_confirmation'); assert.equal(next.confirmed, false);
});

for (const kind of ['registration','device','login','receipt','other-active','conditional-update']) test('Import recovery store: fresh conflicting inventory or work prevents closure / ' + kind, async t => {
  const f = await diagnosisFixture(t), before = JSON.stringify(f.state.rows);
  f.state.owner = kind === 'registration'; f.state.collision = ['device','login'].includes(kind); f.state.otherActive = kind === 'other-active'; f.state.conditionalCloseFailure = kind === 'conditional-update';
  f.state.diagnosisFacts = { completion_record_present: kind === 'receipt' };
  await assert.rejects(closeReview(f), /ROUTER_IMPORT_PLAN_CHANGED/);
  assert.equal(JSON.stringify(f.state.rows), before); assert.equal(f.state.reviewAudits.length, 0);
});

for (const kind of ['startedAt','claimFingerprint','leaseUntil','unknown-error','executing']) test('Import recovery store: execution markers and unknown outcomes cannot be cleared / ' + kind, async t => {
  const f = await diagnosisFixture(t), metadata = f.state.rows[0].metadata_json;
  if (kind === 'unknown-error') metadata.errorCode = 'ROUTER_IMPORT_EXECUTION_UNCONFIRMED'; else if (kind === 'executing') metadata.state = 'executing'; else metadata[kind] = null;
  const before = JSON.stringify(f.state.rows); await assert.rejects(closeReview(f), /ROUTER_IMPORT_PLAN_CHANGED/);
  assert.equal(JSON.stringify(f.state.rows), before); assert.equal(f.state.reviewAudits.length, 0);
});

for (const kind of ['audit','commit']) test('Import recovery store: failure rolls back both closure and audit / ' + kind, async t => {
  const f = await diagnosisFixture(t), before = JSON.stringify(f.state.rows);
  f.state.auditError = kind === 'audit'; f.state.commitError = kind === 'commit'; await assert.rejects(closeReview(f));
  assert.equal(JSON.stringify(f.state.rows), before); assert.equal(f.state.reviewAudits.length, 0); assert.ok(f.state.calls.some(call => call.text === 'ROLLBACK'));
});

test('Import recovery store: foreign actors, changed digest and missing consent never close an approval', async t => {
  const f = await diagnosisFixture(t);
  await assert.rejects(closeReview(f, {}, 'other-admin'), /ROUTER_IMPORT_PREVIEW_NOT_FOUND/);
  await assert.rejects(closeReview(f, { digest: '0'.repeat(64) }), /ROUTER_IMPORT_CONFIRMATION_INVALID/);
  await assert.rejects(closeReview(f, { confirmed: false }), /ROUTER_IMPORT_CONFIRMATION_INVALID/);
  assert.equal(f.state.rows[0].metadata_json.state, 'needs_review'); assert.equal(f.state.reviewAudits.length, 0);
});

test('Import diagnosis store: consistent read-only inspection never changes or requeues an approval', async t => {
  const f = await diagnosisFixture(t), before = JSON.stringify(f.state.rows), offset = f.state.calls.length;
  const result = await f.store.diagnose(actor, f.job.id);
  assert.equal(result.assessment, 'rejected_before_execution_no_inventory_observed'); assert.equal(result.canRetry, false);
  assert.equal(result.executionMarkerPresent, false); assert.equal(result.errorCode, 'ROUTER_IMPORT_WORKER_PLAN_INVALID');
  assert.equal(JSON.stringify(f.state.rows), before);
  const calls = f.state.calls.slice(offset);
  assert.ok(calls.some(call => call.text === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'));
  assert.ok(calls.every(call => !/^(INSERT|UPDATE|DELETE|SELECT.*FOR UPDATE)/is.test(call.text)));
  assert.doesNotMatch(JSON.stringify(result), /guest-701|abcdef12|claimFingerprint|digest|password/);
});

for (const kind of ['registration','device','login','receipt','started','claim','lease','unknown-error']) test('Import diagnosis store: ambiguous evidence never suggests a clean pre-execution rejection / ' + kind, async t => {
  const f = await diagnosisFixture(t), metadata = f.state.rows[0].metadata_json;
  f.state.diagnosisFacts = { registration_present: kind === 'registration', device_reference_present: kind === 'device', login_reference_present: kind === 'login', completion_record_present: kind === 'receipt', matching_completion_record_present: false };
  if (kind === 'started') metadata.startedAt = null;
  if (kind === 'claim') metadata.claimFingerprint = 'PRIVATE_CLAIM';
  if (kind === 'lease') metadata.leaseUntil = 0;
  if (kind === 'unknown-error') metadata.errorCode = 'PRIVATE_DATABASE_ERROR';
  const result = await f.store.diagnose(actor, f.job.id);
  assert.notEqual(result.assessment, 'rejected_before_execution_no_inventory_observed'); assert.equal(result.canRetry, false);
  assert.equal(result.assessment, kind === 'receipt' ? 'completion_record_requires_verification' : 'manual_review_required');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test('Import diagnosis store: foreign and missing approvals stay hidden; invalid input never acquires a connection', async t => {
  const f = await diagnosisFixture(t);
  assert.equal(await f.store.diagnose('other-admin', f.job.id), null); assert.equal(await f.store.diagnose(actor, '999'), null);
  const connects = f.state.connects;
  await assert.rejects(f.store.diagnose('system:worker', f.job.id), /ROUTER_IMPORT_ACTOR_INVALID/);
  await assert.rejects(f.store.diagnose(actor, '0'), /ROUTER_IMPORT_SELECTION_INVALID/);
  assert.equal(f.state.connects, connects);
});

test('Import store: JSONB target key reordering preserves digest, lookup, preview replay and confirmation', async t => {
  const f = fixture(t), job = await f.preview();
  f.state.rows[0].metadata_json.plan.targets = f.state.rows[0].metadata_json.plan.targets.map(target => ({ routerId: target.routerId, username: target.username }));
  assert.deepEqual(Object.keys(f.state.rows[0].metadata_json.plan.targets[0]), ['routerId','username']);
  assert.deepEqual(await f.store.get(actor, { id: job.id }), job);
  assert.deepEqual(await f.preview(), job);
  const queued = await f.approve(job);
  assert.equal(queued.digest, job.digest); assert.equal(queued.status, 'execution_pending');
  assert.deepEqual(await f.approve(job), queued);
});

for (const kind of ['router-id','username','target-order']) test('Import store: reordered JSONB keys never permit changed target values / ' + kind, async t => {
  const f = fixture(t), job = await f.preview();
  const plan = f.state.rows[0].metadata_json.plan;
  plan.targets = plan.targets.map(target => ({ routerId: target.routerId, username: target.username }));
  if (kind === 'router-id') plan.targets[0].routerId = '*B1';
  if (kind === 'username') plan.targets[0].username = 'guest-701-801-abcdef99';
  if (kind === 'target-order') plan.targets.reverse();
  const before = JSON.stringify(f.state.rows), offset = f.state.calls.length;
  assert.deepEqual(await f.store.get(actor, { id: job.id }), { id: job.id, registrationId: 701, status: 'invalid', canConfirm: false, canRetry: false, errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID' });
  assert.equal(JSON.stringify(f.state.rows), before);
  assert.ok(f.state.calls.slice(offset).every(call => !/^(INSERT|UPDATE|DELETE)/i.test(call.text)));
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_STORED_JOB_INVALID/);
  await assert.rejects(f.preview(), /ROUTER_IMPORT_STORED_JOB_INVALID/);
  assert.equal(JSON.stringify(f.state.rows), before);
});

test('Import store: construction is idle; preview works without an existing DB guest', async t => {
  const f = fixture(t); assert.equal(f.state.connects, 0);
  const job = await f.preview();
  assert.equal(job.status, 'awaiting_confirmation'); assert.equal(job.confirmed, false); assert.equal(job.canConfirm, true);
  assert.equal(job.registrationId, 701); assert.deepEqual(job.deviceIds, [801, 802]);
  assert.deepEqual(job.targets, targets.map(item => ({ username: item.username, routerId: item.id })));
  assert.equal(f.state.rows.length, 1); assert.match(job.digest, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(job).includes('password'), false);
  assert.equal(f.state.calls.filter(call => call.text.startsWith('INSERT INTO')).length, 1);
});

test('Import store: confirmation queues exactly once; retries recover the same job', async t => {
  const f = fixture(t), job = await f.preview();
  const queued = await f.approve(job);
  assert.equal(queued.status, 'execution_pending'); assert.equal(queued.confirmed, true); assert.equal(queued.canConfirm, false);
  assert.deepEqual(await f.approve(job), queued);
  assert.deepEqual(await f.preview(), queued);
  assert.equal(f.state.calls.filter(call => call.text.startsWith('UPDATE public.admin_audit_log')).length, 1);
  assert.equal(f.state.rows.length, 1);
});

test('Import store: uppercase UUID is normalized and repeated preview is idempotent', async t => {
  const f = fixture(t), id = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
  const first = await f.preview(id.toUpperCase());
  assert.equal(first.requestId, id); assert.deepEqual(await f.preview(id), first);
  assert.deepEqual(await f.store.get(actor, { requestId: id.toUpperCase() }), first);
  assert.equal(f.state.rows.length, 1);
});

test('Import store: actor isolation hides and rejects another administrator’s approval', async t => {
  const f = fixture(t), job = await f.preview();
  assert.equal(await f.store.get('admin-test-2', { id: job.id }), null);
  await assert.rejects(f.approve(job, {}, 'admin-test-2'), /ROUTER_IMPORT_PREVIEW_NOT_FOUND/);
  assert.equal(f.state.rows[0].action, 'router_import_preview');
});

for (const [name, changes] of [
  ['digest', { digest: '0'.repeat(64) }], ['text', { confirmationText: 'different text' }], ['explicit consent', { confirmed: false }]
]) test('Import store: rejects changed ' + name, async t => {
  const f = fixture(t), job = await f.preview();
  await assert.rejects(f.approve(job, changes), /ROUTER_IMPORT_CONFIRMATION_INVALID/);
  assert.equal(f.state.rows[0].action, 'router_import_preview');
});

test('Import store: evidence age bounds expiry; exact expiry cannot be confirmed', async t => {
  const f = fixture(t); f.state.checkedAt -= 100000;
  const job = await f.preview(); assert.equal(job.expiresAt - job.createdAt, 20000);
  f.state.at = job.expiresAt;
  assert.equal((await f.store.get(actor, { id: job.id })).status, 'expired');
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_PLAN_CHANGED/);
});

for (const change of ['identity', 'extra-account', 'removed-account']) test('Import store: changed router scope blocks confirmation / ' + change, async t => {
  const f = fixture(t), job = await f.preview();
  if (change === 'identity') f.state.users[0].id = '*B1';
  if (change === 'extra-account') f.state.users.push({ id: '*A3', username: 'guest-701-803-abcdef14' });
  if (change === 'removed-account') f.state.users.pop();
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_PLAN_CHANGED/);
  assert.equal(f.state.rows[0].action, 'router_import_preview');
});

for (const flag of ['owner', 'collision']) test('Import store: existing DB target blocks preview and later confirmation / ' + flag, async t => {
  const f = fixture(t); f.state[flag] = true;
  await assert.rejects(f.preview(), /ROUTER_IMPORT_TARGET_EXISTS/); assert.equal(f.state.rows.length, 0);
  f.state[flag] = false; const job = await f.preview(); f.state[flag] = true;
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_TARGET_EXISTS/);
});

for (const mode of ['stale', 'pending', 'empty', 'duplicate-device']) test('Import store: unsafe evidence produces no approval / ' + mode, async t => {
  const f = fixture(t);
  if (mode === 'stale') f.state.checkedAt -= 120000;
  if (mode === 'pending') f.state.jobStatus = 'pending';
  if (mode === 'empty') f.state.users = [];
  if (mode === 'duplicate-device') f.state.users.push({ id: '*A3', username: 'guest-701-801-abcdef14' });
  await assert.rejects(f.preview()); assert.equal(f.state.rows.length, 0);
});

test('Import store: default execution gate rejects confirmation before acquiring a connection', async t => {
  const f = fixture(t, undefined), job = await f.preview();
  // The explicit false setting exercises the same disabled gate as the omitted option.
  const disabled = createRouterImportStore({ pool: { async connect() { throw new Error('UNEXPECTED_CONNECTION'); } } });
  await assert.rejects(disabled.confirm(actor, { id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true }), /ROUTER_IMPORT_EXECUTOR_UNAVAILABLE/);
});

test('Import store: held registration lock prevents preview without persisting an approval', async t => {
  const f = fixture(t); f.state.locked = false;
  await assert.rejects(f.preview(), /ROUTER_IMPORT_LOCK_BUSY/); assert.equal(f.state.rows.length, 0);
});

test('Import store: changed persisted plan is rejected on status lookup', async t => {
  const f = fixture(t), job = await f.preview();
  f.state.rows[0].metadata_json.plan.targets[0].routerId = '*B1';
  const before = JSON.stringify(f.state.rows), offset = f.state.calls.length;
  assert.deepEqual(await f.store.get(actor, { id: job.id }), { id: job.id, registrationId: 701, status: 'invalid', canConfirm: false, canRetry: false, errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID' });
  assert.equal(JSON.stringify(f.state.rows), before);
  assert.ok(f.state.calls.slice(offset).every(call => !/^(INSERT|UPDATE|DELETE)/i.test(call.text)));
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_STORED_JOB_INVALID/);
  await assert.rejects(f.preview(), /ROUTER_IMPORT_STORED_JOB_INVALID/);
  assert.equal(JSON.stringify(f.state.rows), before);
});

test('Import store: failed preview commit rolls back instead of returning success', async t => {
  const f = fixture(t); f.state.commitError = true;
  await assert.rejects(f.preview(), /fixture_commit_failure/);
  assert.equal(f.state.rows.length, 0); assert.equal(f.state.calls.some(call => call.text === 'ROLLBACK'), true);
});

test('Import store: failed confirmation commit leaves the preview unconfirmed', async t => {
  const f = fixture(t), job = await f.preview(); f.state.commitError = true;
  await assert.rejects(f.approve(job), /fixture_commit_failure/);
  assert.equal(f.state.rows[0].action, 'router_import_preview'); assert.equal(f.state.rows[0].metadata_json.state, 'awaiting_confirmation');
});

test('Import store: malformed actor and selection fail before DB access', async t => {
  const f = fixture(t);
  await assert.rejects(f.store.get('system:worker'), /ROUTER_IMPORT_ACTOR_INVALID/);
  await assert.rejects(f.store.get(actor, { id: '0' }), /ROUTER_IMPORT_SELECTION_INVALID/);
  await assert.rejects(f.store.get(actor, { id: '1', requestId: key }), /ROUTER_IMPORT_SELECTION_INVALID/);
  await assert.rejects(f.store.preview(actor, { requestId: key, registrationId: 0 }), /ROUTER_IMPORT_SELECTION_INVALID/);
  assert.equal(f.state.connects, 0);
});

test('Import store: request key cannot be reused for another registration', async t => {
  const f = fixture(t); await f.preview();
  await assert.rejects(f.store.preview(actor, { requestId: key, registrationId: 702 }), /ROUTER_IMPORT_REQUEST_REUSED/);
  const next = await f.preview(otherKey); assert.equal(f.state.rows.length, 2);
  assert.equal((await f.store.get(actor)).id, next.id);
});
