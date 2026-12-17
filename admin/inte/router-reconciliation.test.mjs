import assert from 'node:assert/strict';
import test from 'node:test';
import { compareRouterState } from '../dist/admin-prod-src-router-reconciliation.js';
import { buildMaintenancePlan, assertMaintenancePlanCurrent } from '../dist/admin-prod-src-router-maintenance-plan.js';
import { loadMaintenanceRouterEvidence, loadMaintenanceDatabaseState } from '../dist/admin-prod-src-router-maintenance-state.js';
import { createRouterMaintenanceStore } from '../dist/admin-prod-src-router-maintenance-store.js';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { getRequestActor } from '../dist/admin-prod-src-actor.js';
import { registerAdminAuthGuard } from '../dist/admin-prod-src-auth-guard.js';
import { registerGodmodeRoutes } from '../dist/admin-prod-src-godmode-routes.js';
import { registerRouterMaintenanceRoutes } from '../dist/admin-prod-src-router-maintenance-routes.js';

const name = 'guest-2-24-abcdef12';
const orphanName = 'guest-8-9-ab12cd34';
const reference = (changes = {}) => ({ registrationId: 2, deviceId: 24, username: name, userId: '*10', ...changes });
const entry = (id = '*10', username = name) => ({ id, username });
const snapshot = (changes = {}) => ({ users: [], sessions: [], cookies: [], ...changes });
const issue = (row, code) => assert.ok(row.issues.includes(code), JSON.stringify(row.issues));
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test('Router reconciliation: matching references retain user, session and cookie observations', () => {
  const state = snapshot({ users: [entry()], sessions: [entry('*1')], cookies: [entry('*1')] });
  const report = compareRouterState([reference()], state);
  assert.equal(report.state, 'aligned');
  assert.deepEqual(report.rows[0].issues, []);
  assert.deepEqual(report.rows[0].users, state.users);
  assert.deepEqual(report.rows[0].sessions, state.sessions);
  assert.deepEqual(report.rows[0].cookies, state.cookies);
  assert.equal(report.rows[0].conflictingIdOwner, null);
  assert.deepEqual(report.orphans, []);
});

test('Router reconciliation: a valid account without active sessions is not a discrepancy', () => {
  const report = compareRouterState([reference()], snapshot({ users: [entry()] }));
  assert.equal(report.state, 'aligned');
  assert.deepEqual(report.rows[0].issues, []);
});

test('Router reconciliation: a complete empty router snapshot reports a missing expected user', () => {
  const report = compareRouterState([reference()], snapshot());
  assert.equal(report.state, 'differences');
  assert.deepEqual(report.rows[0].issues, ['router_user_missing']);
  assert.deepEqual(report.rows[0].users, []);
});

test('Router reconciliation: migration distinguishes current username from a reassigned old ID', () => {
  const report = compareRouterState([reference()], snapshot({ users: [entry('*31'), entry('*10', 'infrastructure-user')] }));
  issue(report.rows[0], 'router_id_changed');
  issue(report.rows[0], 'stored_id_reassigned');
  assert.deepEqual(report.rows[0].users, [entry('*31')]);
  assert.deepEqual(report.rows[0].conflictingIdOwner, entry('*10', 'infrastructure-user'));
  assert.deepEqual(report.orphans, []);
});

test('Router reconciliation: a reused old ID never substitutes for an absent guest username', () => {
  const report = compareRouterState([reference()], snapshot({ users: [entry('*10', 'unrelated-account')] }));
  issue(report.rows[0], 'router_user_missing');
  issue(report.rows[0], 'stored_id_reassigned');
  assert.deepEqual(report.rows[0].users, []);
  assert.deepEqual(report.rows[0].conflictingIdOwner, entry('*10', 'unrelated-account'));
});

test('Router reconciliation: missing stored router ID remains explicit even with a matching username', () => {
  const report = compareRouterState([reference({ userId: null })], snapshot({ users: [entry()] }));
  assert.equal(report.state, 'differences');
  assert.deepEqual(report.rows[0].issues, ['stored_id_missing']);
});

test('Router reconciliation: duplicate router usernames remain ambiguous instead of selecting one', () => {
  const report = compareRouterState([reference()], snapshot({ users: [entry(), entry('*11')] }));
  issue(report.rows[0], 'duplicate_router_username');
  assert.equal(report.rows[0].users.length, 2);
  assert.equal(report.state, 'differences');
});

test('Router reconciliation: protected zero IDs and equivalent zero spellings are flagged', () => {
  for (const id of ['*0', '*00']) {
    const report = compareRouterState([reference({ userId: id })], snapshot({ users: [entry(id)] }));
    issue(report.rows[0], 'protected_router_user');
    assert.equal(report.state, 'differences');
  }
});

test('Router reconciliation: identical stored references are deduplicated without a false conflict', () => {
  const report = compareRouterState([reference(), reference()], snapshot({ users: [entry()] }));
  assert.equal(report.rows.length, 1);
  assert.deepEqual(report.rows[0].issues, []);
  assert.equal(report.state, 'aligned');
});

test('Router reconciliation: incompatible database references for one username remain conflicts', () => {
  const report = compareRouterState([reference(), reference({ registrationId: 3, deviceId: 25, userId: '*20' })],
    snapshot({ users: [entry()] }));
  assert.equal(report.rows.length, 2);
  for (const row of report.rows) issue(row, 'conflicting_database_reference');
  issue(report.rows[1], 'invalid_database_reference');
  assert.deepEqual(report.orphans, []);
});

test('Router reconciliation: account namespace and encoded registration/device ownership must agree', () => {
  for (const username of ['admin', 'guest-3-24-abcdef12', 'guest-2-25-abcdef12']) {
    const report = compareRouterState([reference({ username })], snapshot({ users: [entry('*10', username)] }));
    issue(report.rows[0], 'invalid_database_reference');
    assert.equal(report.state, 'differences');
    assert.deepEqual(report.orphans, []);
  }
});

test('Router reconciliation: orphan managed users and their dynamic state are grouped by exact name', () => {
  const report = compareRouterState([reference()], snapshot({
    users: [entry(), entry('*21', orphanName), entry('*0', 'admin')],
    sessions: [entry('*2', orphanName), entry('*3', 'admin')], cookies: [entry('*2', orphanName)]
  }));
  assert.deepEqual(report.rows[0].issues, []);
  assert.equal(report.orphans.length, 1);
  assert.equal(report.orphans[0].username, orphanName);
  assert.deepEqual(report.orphans[0].issues, ['database_reference_missing']);
  assert.deepEqual(report.orphans[0].users, [entry('*21', orphanName)]);
  assert.deepEqual(report.orphans[0].sessions, [entry('*2', orphanName)]);
  assert.deepEqual(report.orphans[0].cookies, [entry('*2', orphanName)]);
  assert.equal(report.state, 'differences');
});

test('Router reconciliation: dynamic leftovers remain visible even when no user account exists', () => {
  const report = compareRouterState([reference()], snapshot({ sessions: [entry('*1'), entry('*2', orphanName)],
    cookies: [entry('*1'), entry('*2', orphanName)] }));
  issue(report.rows[0], 'router_user_missing');
  issue(report.rows[0], 'dynamic_state_without_user');
  assert.equal(report.rows[0].sessions.length, 1);
  assert.equal(report.rows[0].cookies.length, 1);
  assert.equal(report.orphans.length, 1);
  assert.deepEqual(report.orphans[0].users, []);
  assert.equal(report.orphans[0].sessions.length, 1);
  assert.equal(report.orphans[0].cookies.length, 1);
});

test('Router reconciliation: inputs remain unchanged and private extra fields never enter reports', () => {
  const marker = 'PRIVATE_RECONCILIATION_FIXTURE';
  const references = freeze([reference({ email: marker, password: marker })]);
  const state = freeze(snapshot({ users: [{ ...entry('*31'), password: marker },
    { ...entry('*10', 'infrastructure-user'), token: marker }],
    sessions: [{ ...entry('*1'), secret: marker }], cookies: [{ ...entry('*1'), secret: marker }] }));
  const report = compareRouterState(references, state);
  assert.equal(JSON.stringify(report).includes(marker), false);
  report.rows[0].reference.userId = '*FF';
  report.rows[0].users[0].username = 'changed';
  report.rows[0].sessions[0].username = 'changed';
  report.rows[0].cookies[0].username = 'changed';
  report.rows[0].conflictingIdOwner.username = 'changed';
  assert.equal(references[0].userId, '*10');
  assert.equal(state.users[0].username, name);
  assert.equal(state.users[1].username, 'infrastructure-user');
  assert.equal(state.sessions[0].username, name);
  assert.equal(state.cookies[0].username, name);
});

test('Router reconciliation: incomplete or malformed router snapshots are never interpreted as empty', () => {
  const invalid = [null, {}, [], { users: [], sessions: [] }, snapshot({ users: null })];
  for (const value of invalid) assert.throws(() => compareRouterState([], value), /^Error: ROUTER_SNAPSHOT_INVALID$/);
  for (const kind of ['users', 'sessions', 'cookies']) {
    for (const value of [null, {}, entry('invalid'), entry('*1', ''), entry('*1', 'bad\nname'), entry('*1', 'x'.repeat(161))]) {
      assert.throws(() => compareRouterState([], snapshot({ [kind]: [value] })), /^Error: ROUTER_SNAPSHOT_INVALID$/);
    }
    assert.throws(() => compareRouterState([], snapshot({ [kind]: [entry('*1'), entry('*1', 'other')] })), /^Error: ROUTER_SNAPSHOT_INVALID$/);
  }
});

test('Router reconciliation: malformed database references cannot produce a successful report', () => {
  for (const values of [null, {}, [null], [reference({ registrationId: 0 })], [reference({ registrationId: '2' })],
    [reference({ registrationId: Number.MAX_SAFE_INTEGER + 1 })], [reference({ deviceId: -1 })],
    [reference({ username: '' })], [reference({ username: 'bad\nname' })], [reference({ username: 'x'.repeat(161) })],
    [reference({ userId: 'invalid' })], [reference({ userId: undefined })]]) {
    assert.throws(() => compareRouterState(values, snapshot()), /^Error: DATABASE_REFERENCES_INVALID$/);
  }
});

test('Router reconciliation: oversized datasets reject instead of silently truncating', () => {
  assert.throws(() => compareRouterState(Array(10001).fill(reference()), snapshot()), /^Error: DATABASE_REFERENCES_INVALID$/);
  for (const kind of ['users', 'sessions', 'cookies']) {
    assert.throws(() => compareRouterState([], snapshot({ [kind]: Array(10001).fill(entry()) })), /^Error: ROUTER_SNAPSHOT_INVALID$/);
  }
});

test('Router reconciliation: complete empty state and unrelated RouterOS accounts do not imply conflicts', () => {
  assert.deepEqual(compareRouterState([], snapshot()), { state: 'aligned', rows: [], orphans: [] });
  const report = compareRouterState([], snapshot({ users: [entry('*0', 'admin'), entry('*1', 'infrastructure-user')],
    sessions: [entry('*1', 'infrastructure-user')], cookies: [entry('*1', 'infrastructure-user')] }));
  assert.deepEqual(report, { state: 'aligned', rows: [], orphans: [] });
  assert.equal(Object.hasOwn(report, 'authorized'), false);
  assert.equal(Object.hasOwn(report, 'cleanupPlan'), false);
});

test('Router reconciliation: expected absence accepts a fully removed historical guest', () => {
  for (const userId of ['*10', null]) {
    const report = compareRouterState([reference({ userId, expectedPresence: 'absent' })], snapshot());
    assert.equal(report.state, 'aligned');
    assert.deepEqual(report.rows[0].issues, []);
    assert.equal(report.rows[0].reference.expectedPresence, 'absent');
    assert.deepEqual(report.orphans, []);
  }
});

test('Router reconciliation: an unrelated reuse of an absent historical ID is metadata, not guest presence', () => {
  const state = freeze(snapshot({ users: [entry('*10', 'infrastructure-user')] }));
  const report = compareRouterState([reference({ expectedPresence: 'absent' })], state);
  assert.equal(report.state, 'aligned');
  assert.deepEqual(report.rows[0].issues, []);
  assert.deepEqual(report.rows[0].users, []);
  assert.deepEqual(report.rows[0].conflictingIdOwner, entry('*10', 'infrastructure-user'));
  assert.equal(state.users[0].username, 'infrastructure-user');
});

test('Router reconciliation: expected absence flags every remaining owned resource kind', () => {
  for (const kind of ['users', 'sessions', 'cookies']) {
    const report = compareRouterState([reference({ userId: null, expectedPresence: 'absent' })],
      snapshot({ [kind]: [entry(kind === 'users' ? '*31' : '*1')] }));
    assert.equal(report.state, 'differences');
    issue(report.rows[0], 'unexpected_router_presence');
    assert.equal(report.rows[0].issues.includes('router_user_missing'), false);
    assert.equal(report.rows[0].issues.includes('stored_id_missing'), false);
    assert.equal(report.rows[0][kind].length, 1);
  }
});

test('Router reconciliation: expected absence preserves protected and ambiguous current-user warnings', () => {
  const report = compareRouterState([reference({ expectedPresence: 'absent' })],
    snapshot({ users: [entry('*0'), entry('*31')] }));
  for (const code of ['unexpected_router_presence', 'protected_router_user', 'duplicate_router_username']) issue(report.rows[0], code);
  assert.equal(report.state, 'differences');
});

test('Router reconciliation: unsupported expected-presence values reject instead of hiding differences', () => {
  for (const expectedPresence of [null, '', 'transition', 'ignored', true, 0, {}]) {
    assert.throws(() => compareRouterState([reference({ expectedPresence })], snapshot()),
      /^Error: DATABASE_REFERENCES_INVALID$/);
  }
});

test('Router reconciliation: explicit presence normalizes with the default while contradictory expectations remain conflicts', () => {
  const report = compareRouterState([reference(), reference({ expectedPresence: 'present' })],
    snapshot({ users: [entry()] }));
  assert.equal(report.rows.length, 1);
  assert.equal(report.state, 'aligned');
  const missing = compareRouterState([reference({ expectedPresence: 'present' })], snapshot());
  issue(missing.rows[0], 'router_user_missing');
  const conflict = compareRouterState([reference(), reference({ expectedPresence: 'absent' })],
    snapshot({ users: [entry()] }));
  assert.equal(conflict.rows.length, 2);
  for (const row of conflict.rows) issue(row, 'conflicting_database_reference');
  issue(conflict.rows[1], 'unexpected_router_presence');
});


const maintenanceNow = 1000000;
function maintenanceInput(action = 'restore_router') {
  return { action, actor: 'maintenance-fixture', now: maintenanceNow, checkedAt: maintenanceNow,
    database: { registrationId: 2, version: 'ab'.repeat(32), status: 'verified', revoked: false,
      expiresAt: maintenanceNow + 3600000, blockers: [], devices: [
        { id: 24, username: name, routerId: '*10', expectedPresent: true, profile: 'day', credentialsAvailable: true },
        { id: 26, username: null, routerId: null, expectedPresent: false, profile: null, credentialsAvailable: false }] },
    snapshot: snapshot(action === 'adopt_router' ? { users: [entry('*31')] } : {}) };
}
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance plan: exact effects, complete scope, immutable inputs / ' + action, () => {
  const input = freeze(maintenanceInput(action)), before = JSON.stringify(input);
  const plan = buildMaintenancePlan(input);
  assert.equal(plan.action, action); assert.equal(plan.actor, input.actor);
  assert.deepEqual(plan.deviceIds, [24,26]); assert.equal(plan.expiresAt, maintenanceNow + 120000);
  assert.match(plan.digest, /^[a-f0-9]{64}$/); assert.match(plan.stateDigest, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.effects) && Object.isFrozen(plan.deviceIds));
  if (action === 'delete_database') {
    assert.deepEqual(plan.effects, []); assert.match(plan.confirmationText, /Router accounts remain/);
  } else {
    assert.deepEqual(plan.effects, [{ deviceId: 24, username: name, previousRouterId: '*10',
      routerId: action === 'adopt_router' ? '*31' : null, profile: action === 'adopt_router' ? null : 'day',
      endsAt: action === 'adopt_router' ? null : input.database.expiresAt,
      effect: action === 'adopt_router' ? 'update_database_reference' : 'create_router_account' }]);
    assert.ok(Object.isFrozen(plan.effects[0]));
  }
  assert.equal(JSON.stringify(input), before);
  const fresh = buildMaintenancePlan({ ...input, now: maintenanceNow + 10, checkedAt: maintenanceNow + 10 });
  assert.doesNotThrow(() => assertMaintenancePlanCurrent(plan, fresh, input.actor, maintenanceNow + 10));
});
for (const action of ['adopt_router','restore_router']) for (const kind of ['revoked','expired','unverified','missing-expiry']) test('Maintenance plan: never reopens inactive access / ' + action + ' / ' + kind, () => {
  const input = maintenanceInput(action);
  if (kind === 'revoked') input.database.revoked = true;
  if (kind === 'expired') input.database.expiresAt = maintenanceNow;
  if (kind === 'unverified') input.database.status = 'pending';
  if (kind === 'missing-expiry') input.database.expiresAt = null;
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_ACCESS_NOT_ACTIVE$/);
});
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance plan: open operation blocks every action / ' + action, () => {
  const input = maintenanceInput(action); input.database.blockers = ['operation:fixture'];
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_OPERATION_IN_PROGRESS$/);
});
for (const age of [-1,120000,120001]) test('Maintenance plan: future or expired evidence rejects at the boundary / ' + age, () => {
  const input = maintenanceInput(); input.checkedAt = maintenanceNow - age;
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_EVIDENCE_INVALID$/);
});
test('Maintenance plan: evidence just inside the boundary is accepted without extending its lifetime', () => {
  const input = maintenanceInput(); input.checkedAt = maintenanceNow - 119999;
  assert.equal(buildMaintenancePlan(input).expiresAt, maintenanceNow + 1);
  input.database.expiresAt = maintenanceNow + 1;
  assert.equal(buildMaintenancePlan(input).effects[0].endsAt, maintenanceNow + 1);
});
for (const kind of ['duplicate-device','foreign-registration','foreign-device','protected-id','missing-name','invalid-profile']) test('Maintenance plan: invalid device identities reject / ' + kind, () => {
  const input = maintenanceInput(), device = input.database.devices[0];
  if (kind === 'duplicate-device') input.database.devices.push({ ...device });
  if (kind === 'foreign-registration') device.username = 'guest-3-24-abcdef12';
  if (kind === 'foreign-device') device.username = 'guest-2-25-abcdef12';
  if (kind === 'protected-id') device.routerId = '*00';
  if (kind === 'missing-name') device.username = null;
  if (kind === 'invalid-profile') device.profile = '';
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_(DEVICE_INVALID|IDENTITY_CONFLICT)$/);
});
for (const kind of ['sessions','cookies']) test('Maintenance plan: dynamic leftovers prevent account restoration / ' + kind, () => {
  const input = maintenanceInput(); input.snapshot[kind] = [entry('*1')];
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_DYNAMIC_STATE_REQUIRES_REVIEW$/);
});
for (const kind of ['credentials','profile']) test('Maintenance plan: restoration requires stored credentials and profile / ' + kind, () => {
  const input = maintenanceInput();
  if (kind === 'credentials') input.database.devices[0].credentialsAvailable = false;
  else input.database.devices[0].profile = null;
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_CREDENTIALS_UNAVAILABLE$/);
});
for (const action of ['adopt_router','restore_router']) test('Maintenance plan: aligned accounts produce no write plan / ' + action, () => {
  const input = maintenanceInput(action); input.snapshot.users = [entry('*10')];
  assert.throws(() => buildMaintenancePlan(input), /^Error: MAINTENANCE_NOTHING_TO_DO$/);
});
for (const kind of ['digest','text','effect','device','actor','database','expiry']) test('Maintenance plan: approval cannot survive tampering or changed state / ' + kind, () => {
  const input = maintenanceInput(), approved = structuredClone(buildMaintenancePlan(input));
  let fresh = buildMaintenancePlan(input);
  if (kind === 'digest') approved.digest = 'cd'.repeat(32);
  if (kind === 'text') approved.confirmationText += '!';
  if (kind === 'effect') approved.effects[0].endsAt++;
  if (kind === 'device') approved.deviceIds.pop();
  if (kind === 'actor') fresh = buildMaintenancePlan({ ...input, actor: 'another-actor' });
  if (kind === 'database') { input.database.version = 'cd'.repeat(32); fresh = buildMaintenancePlan(input); }
  assert.throws(() => assertMaintenancePlanCurrent(approved, fresh, input.actor,
    kind === 'expiry' ? approved.expiresAt : maintenanceNow), /^Error: MAINTENANCE_PLAN_CHANGED$/);
});
test('Maintenance plan: deletion can remove inactive database data but never plans router writes', () => {
  const input = maintenanceInput('delete_database'); input.database.revoked = true; input.database.status = 'cancelled'; input.database.expiresAt = null;
  input.snapshot = snapshot({ users: [entry('*31'),entry('*0','admin')], sessions: [entry('*1')], cookies: [entry('*2')] });
  const before = JSON.stringify(input.snapshot), plan = buildMaintenancePlan(input);
  assert.deepEqual(plan.effects, []); assert.deepEqual(plan.deviceIds, [24,26]);
  assert.equal(JSON.stringify(input.snapshot), before);
  assert.match(plan.confirmationText, /Automatic expiry cleanup.*no longer applies/);
});

function evidenceFixture(change = () => {}) {
  const value = { state: 'differences', checking: false, checkedAt: maintenanceNow,
    report: { rows: [{ users: [entry()], sessions: [], cookies: [] }], orphans: [] } };
  const job = { status: 'succeeded', result_json: value }, commands = [];
  change(job, value);
  return { commands, client: { async query(command) { commands.push(command); return { rows: [job] }; } } };
}
test('Maintenance evidence: only bounded SELECTs, detached fields and deduplicated entries leave the adapter', async () => {
  const f = evidenceFixture((_job,value) => { value.report.rows.push(structuredClone(value.report.rows[0])); value.report.rows[0].users[0].privateField = 'PRIVATE_EVIDENCE'; });
  const result = await loadMaintenanceRouterEvidence(f.client, maintenanceNow);
  assert.deepEqual(result, { checkedAt: maintenanceNow, snapshot: snapshot({ users: [entry()] }) });
  assert.equal(f.commands.length, 1); assert.match(f.commands[0].text, /^SELECT /);
  assert.equal(f.commands[0].query_timeout, 12000);
  assert.equal(JSON.stringify(result).includes('PRIVATE_EVIDENCE'), false);
});
for (const kind of ['pending','running','failed','future','expired','checking','unknown','stale','unsupported-state','no-report','missing-users','missing-sessions','missing-cookies','conflict','invalid-id']) test('Maintenance evidence: incomplete or unsafe queue evidence rejects / ' + kind, async () => {
  const f = evidenceFixture((job,value) => {
    if (['pending','running','failed'].includes(kind)) job.status = kind;
    if (kind === 'future') value.checkedAt++;
    if (kind === 'expired') value.checkedAt -= 120000;
    if (kind === 'checking') value.checking = true;
    if (['unknown','stale'].includes(kind)) value.state = kind;
    if (kind === 'unsupported-state') value.state = 'unsupported';
    if (kind === 'no-report') value.report = null;
    if (kind.startsWith('missing-')) delete value.report.rows[0][kind.slice(8)];
    if (kind === 'conflict') value.report.orphans.push({ users: [entry('*10',orphanName)], sessions: [], cookies: [] });
    if (kind === 'invalid-id') value.report.rows[0].users[0].id = 'invalid';
  });
  await assert.rejects(loadMaintenanceRouterEvidence(f.client, maintenanceNow), /^Error: MAINTENANCE_EVIDENCE_INVALID$/);
});

for (const state of ['needs_review','in_progress']) test('Maintenance evidence: completed mixed inventory is accepted without authorizing a mutation / ' + state, async () => {
  const f = evidenceFixture((_job, value) => { value.state = state; });
  const result = await loadMaintenanceRouterEvidence(f.client, maintenanceNow);
  assert.deepEqual(result, { checkedAt: maintenanceNow, snapshot: snapshot({ users: [entry()] }) });
  assert.equal(f.commands.length, 1);
  assert.match(f.commands[0].text, /^SELECT /);
});

for (const state of ['needs_review','in_progress']) for (const kind of ['checking','expired','incomplete']) test('Maintenance evidence: mixed state never bypasses evidence validation / ' + state + ' / ' + kind, async () => {
  const f = evidenceFixture((_job, value) => {
    value.state = state;
    if (kind === 'checking') value.checking = true;
    if (kind === 'expired') value.checkedAt -= 120000;
    if (kind === 'incomplete') delete value.report.rows[0].cookies;
  });
  await assert.rejects(loadMaintenanceRouterEvidence(f.client, maintenanceNow), /^Error: MAINTENANCE_EVIDENCE_INVALID$/);
});

for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance store: needs_review inventory permits an individually valid confirmed intent / ' + action, async () => {
  const f = maintenanceStoreFixture(action); f.evidence.state = 'needs_review';
  const job = await f.store.preview(storeActor, f.input);
  assert.equal(job.status, 'awaiting_confirmation');
  assert.equal(job.confirmed, false);
  const accepted = await f.store.confirm(storeActor, storeApproval(job));
  assert.equal(accepted.status, 'execution_pending');
  assert.equal(accepted.confirmed, true);
  assert.ok(storeWrites(f).every(command => /^(INSERT INTO|UPDATE) public\.admin_audit_log/.test(command.text)));
});

for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance store: needs_review never bypasses a blocker on the selected guest / ' + action, async () => {
  const f = maintenanceStoreFixture(action); f.evidence.state = 'needs_review';
  f.database[2] = [{ kind: 'revocation', id: '1', status: 'needs_review', has_claim: false }];
  await assert.rejects(f.store.preview(storeActor, f.input), /^Error: MAINTENANCE_OPERATION_IN_PROGRESS$/);
  assert.equal(f.records.size, 0);
  assert.equal(storeWrites(f).length, 0);
});

function databaseStateFixture(change = () => {}) {
  const rows = [
    [{ id: 2, status: 'verified', revoked: false, expires_ms: maintenanceNow + 3600000, registration_version: 'v1', revocation_id: null }],
    [{ id: 24, username: name, router_id: '*10', profile: 'day', login_active: true, login_count: 1,
      credentials_available: true, credential_version: 'PRIVATE_CREDENTIAL_FINGERPRINT' }], [], [{ device_id: 24, mikrotik_username: name, mikrotik_user_id: '*10' }], [], [] ];
  const commands = []; change(rows);
  return { commands, client: { async query(command) {
    assert.ok(commands.length < rows.length, 'Unexpected SQL'); commands.push(command);
    assert.equal(command.query_timeout, 12000); assert.match(command.text, /^SELECT /);
    return { rows: rows[commands.length - 1] };
  } } };
}
test('Maintenance database state: projects safe devices, hashes versions and performs only parameterized reads', async () => {
  const f = databaseStateFixture(), result = await loadMaintenanceDatabaseState(f.client, 2);
  assert.equal(f.commands.length, 6); assert.ok(f.commands.every(value => value.values[0] === 2));
  assert.equal(result.registrationId, 2); assert.match(result.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.devices, [{ id: 24, username: name, routerId: '*10', profile: 'day', expectedPresent: true, credentialsAvailable: true }]);
  assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
  const changed = databaseStateFixture(rows => { rows[1][0].credential_version = 'changed'; });
  assert.notEqual((await loadMaintenanceDatabaseState(changed.client, 2)).version, result.version);
});
for (const kind of ['pending','claimed','uncertain-activation','duplicate-login','missing-device','without-login','queued','cross-registration']) test('Maintenance database state: blockers are explicit / ' + kind, async () => {
  const f = databaseStateFixture(rows => {
    if (kind === 'pending') rows[2] = [{ kind: 'extension', id: '1', status: 'pending', has_claim: false }];
    if (kind === 'claimed') rows[2] = [{ kind: 'revocation', id: '1', status: 'succeeded', has_claim: true }];
    if (kind === 'uncertain-activation') rows[2] = [{ kind: 'activation', id: '1', status: 'succeeded', has_claim: false, router_create_state: 'unknown' }];
    if (kind === 'duplicate-login') rows[1][0].login_count = 2;
    if (kind === 'missing-device') rows[3] = [{ device_id: 26, mikrotik_username: 'guest-2-26-abcdef12' }];
    if (kind === 'without-login') { rows[1][0].username = null; rows[3] = [{ device_id: 24, mikrotik_username: name }]; }
    if (kind === 'queued') rows[4] = [{ id: '51', state: 'needs_review' }];
    if (kind === 'cross-registration') rows[5] = [{ present: 1 }];
  });
  const result = await loadMaintenanceDatabaseState(f.client, 2);
  const expected = { pending: 'operation:extension:1', claimed: 'operation:revocation:1',
    'uncertain-activation': 'operation:activation:1', 'duplicate-login': 'multiple_device_logins',
    'missing-device': 'reference_device_missing', 'without-login': 'reference_without_login',
    queued: 'maintenance:51', 'cross-registration': 'cross_registration_reference' }[kind];
  assert.ok(result.blockers.includes(expected), JSON.stringify(result.blockers));
});
test('Maintenance database state: invalid registration never queries; absent registration stops immediately', async () => {
  const f = databaseStateFixture();
  await assert.rejects(loadMaintenanceDatabaseState(f.client, 0), /^Error: MAINTENANCE_REGISTRATION_INVALID$/);
  assert.equal(f.commands.length, 0);
  const absent = databaseStateFixture(rows => { rows[0] = []; });
  await assert.rejects(loadMaintenanceDatabaseState(absent.client, 2), /^Error: MAINTENANCE_REGISTRATION_NOT_FOUND$/);
  assert.equal(absent.commands.length, 1);
});


const storeActor = 'store-fixture';
function maintenanceStoreFixture(action = 'restore_router', executionEnabled = true) {
  const f = { records: new Map(), commands: [], releases: [], acquisitions: 0, serial: 0, now: maintenanceNow,
    registrationLock: true, requestLock: true, registrationExists: true };
  databaseStateFixture(rows => { f.database = rows; });
  evidenceFixture((job,value) => { f.evidenceJob = job; f.evidence = value; });
  f.evidence.report.rows[0].users = action === 'adopt_router' ? [entry('*31')] : [];
  f.input = { requestId: 'ABCDEF12-1111-4111-8111-111111111111', action, registrationId: 2 };
  const result = rows => ({ rows: structuredClone(rows), rowCount: rows.length });
  f.pool = { async connect() {
    f.acquisitions++; let draft = null;
    return { release(discard) { f.releases.push(discard); draft = null; }, async query(command) {
      const { text, values } = command; f.commands.push(structuredClone(command));
      assert.equal(command.query_timeout, 12000);
      if (f.failAt?.test(text) || text === 'ROLLBACK' && f.failRollback || f.failSecondChild && text.startsWith('INSERT INTO public.admin_audit_log') && !text.includes('router_maintenance_batch_preview') && values[1] === '3') throw new Error('PRIVATE_STORE_FAILURE');
      if (text === 'BEGIN') { draft = new Map(structuredClone([...f.records])); return result([]); }
      if (text === 'COMMIT') { assert.ok(draft); f.records = draft; draft = null; return result([]); }
      if (text === 'ROLLBACK') { draft = null; return result([]); }
      if (text.startsWith('SELECT id::text FROM public.admin_audit_log WHERE')) {
        assert.equal(draft,null); assert.equal(values.length,2);
        assert.match(text,/actor_id=\$1/); assert.match(text,/action='router_maintenance_batch_preview'/);
        assert.match(text,/target_type='registration'/); assert.match(text,/result='success'/);
        assert.match(text,/metadata_json->>'requestId'=\$2/); assert.equal(text.includes('FOR UPDATE'),false);
        return result([...f.records.values()].filter(row => row.actor_id === values[0] && row.action === 'router_maintenance_batch_preview' && row.metadata_json.requestId === values[1])
          .sort((a,b) => Number(b.id)-Number(a.id)).slice(0,1).map(row => ({ id: row.id })));
      }
      assert.ok(draft, 'Every SQL operation must be inside a transaction');
      if (text.startsWith('SET LOCAL ')) {
        assert.ok(["SET LOCAL lock_timeout='3s'", "SET LOCAL statement_timeout='12s'", "SET LOCAL idle_in_transaction_session_timeout='15s'"].includes(text));
        return result([]);
      }
      if (text.startsWith('SELECT pg_try_advisory_xact_lock')) return result([{ locked: text.includes('hashtext') ? f.requestLock : f.registrationLock }]);
      if (text === 'SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE') return result(f.registrationExists ? [{ id: values[0] }] : []);
      if (text.startsWith('SELECT id::text,metadata_json FROM public.admin_audit_log')) {
        assert.match(text, /actor_type='authentik_user'/); assert.match(text, /actor_id=\$1/);
        let rows = [...draft.values()].filter(row => row.actor_id === values[0] && row.action === 'router_maintenance_batch_preview');
        rows = text.includes('id=$2::bigint') ? rows.filter(row => row.id === values[1]) : rows.filter(row => row.metadata_json.requestId === values[1]);
        return result(rows.sort((a,b) => Number(b.id)-Number(a.id)).slice(0,1));
      }
      if (text.startsWith('SELECT a.id::text')) {
        assert.match(text, /actor_type='authentik_user'/); assert.match(text, /a.actor_id=\$1/);
        if (text.includes('FOR UPDATE OF a')) f.onLockedRead?.(draft);
        let rows = [...draft.values()].filter(row => row.actor_id === values[0] && ['router_maintenance_preview','router_maintenance_confirmed'].includes(row.action));
        if (text.includes('a.id=$2::bigint')) rows = rows.filter(row => row.id === values[1]);
        else if (text.includes("a.metadata_json->>'requestId'=$2")) rows = rows.filter(row => row.metadata_json.requestId === values[1]);
        else rows = rows.filter(row => ['execution_pending','executing','needs_review'].includes(row.metadata_json.state) ||
          row.metadata_json.state === 'awaiting_confirmation' && row.metadata_json.plan.expiresAt > f.now);
        return result(rows.sort((a,b) => Number(b.id)-Number(a.id)).slice(0,1));
      }
      if (text.startsWith('INSERT INTO public.admin_audit_log')) {
        const id = String(++f.serial);
        draft.set(id, { id, actor_id: values[0], target_id: values[1], action: text.includes("'router_maintenance_batch_preview'") ? 'router_maintenance_batch_preview' : 'router_maintenance_preview', metadata_json: JSON.parse(values[2]) });
        return result([{ id }]);
      }
      if (text.startsWith("UPDATE public.admin_audit_log SET action='router_maintenance_confirmed'")) {
        assert.match(text, /actor_id=\$2/); assert.match(text, /FOR|expiresAt/); assert.match(text, /digest'=?\$4/);
        const row = draft.get(values[0]);
        if (f.zeroConfirmation || f.zeroConfirmationId === values[0] || !row || row.actor_id !== values[1] || row.action !== 'router_maintenance_preview' ||
            row.metadata_json.state !== 'awaiting_confirmation' || row.metadata_json.plan.digest !== values[3] || row.metadata_json.plan.expiresAt <= f.now) return result([]);
        row.action = 'router_maintenance_confirmed'; row.metadata_json.state = 'execution_pending'; row.metadata_json.confirmedAt = values[2];
        return result([{ id: row.id }]);
      }
      if (text.startsWith('UPDATE public.admin_audit_log SET metadata_json=')) {
        const row = draft.get(values[0]);
        if (row?.actor_id === values[1] && row.action === 'router_maintenance_preview') { row.metadata_json.state = 'cancelled'; row.metadata_json.completedAt = values[2]; }
        return result([]);
      }
      const database = f.databaseFor?.(values?.[0]) ?? f.database;
      if (text.startsWith('SELECT id,status,access_revoked_at')) return result(database[0]);
      if (text.startsWith('SELECT d.id')) return result(database[1]);
      if (text.startsWith("SELECT 'activation' AS kind")) return result(database[2]);
      if (text.startsWith("SELECT 'login' AS kind")) return result(database[3]);
      if (text.startsWith("SELECT id::text,metadata_json->>'state'")) return result([...database[4], ...[...draft.values()]
        .filter(row => row.target_id === String(values[0]) && row.action === 'router_maintenance_confirmed' && ['execution_pending','executing','needs_review'].includes(row.metadata_json.state))
        .map(row => ({ id: row.id, state: row.metadata_json.state }))]);
      if (text.startsWith('SELECT 1 FROM public.hotspot_logins')) return result(database[5]);
      if (text.startsWith('SELECT status,result_json')) return result([f.evidenceJob]);
      assert.fail('Unexpected SQL: ' + text);
    } };
  } };
  f.store = createRouterMaintenanceStore({ pool: f.pool, executionEnabled, now: () => f.now });
  return f;
}
function batchStoreFixture(action = 'restore_router') {
  const f = maintenanceStoreFixture(action), other = structuredClone(f.database), otherName = 'guest-3-25-abcdef12';
  other[0][0].id = 3; other[1][0].id = 25; other[1][0].username = otherName;
  other[3][0] = { device_id: 25, mikrotik_username: otherName, mikrotik_user_id: '*11' };
  other[1][0].router_id = '*11'; f.databaseFor = id => id === 3 ? other : f.database;
  if (action === 'adopt_router') f.evidence.report.rows.push({ users: [entry('*32',otherName)], sessions: [], cookies: [] });
  f.batchInput = { requestId: f.input.requestId, action, registrationIds: [3,2] }; return f;
}
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance batch: atomic preview, replay, status and actor isolation / ' + action, async () => {
  const f = batchStoreFixture(action), batch = await f.store.previewBatch(storeActor,f.batchInput);
  assert.deepEqual(batch.registrationIds,[2,3]); assert.equal(batch.jobs.length,2); assert.equal(batch.canConfirm,true);
  assert.ok(batch.jobs.every(job => !job.confirmed && job.status === 'awaiting_confirmation'));
  assert.equal(f.records.size,3); assert.match(batch.digest,/^[a-f0-9]{64}$/);
  assert.deepEqual(await f.store.previewBatch(storeActor,{ ...f.batchInput, registrationIds: [2,3] }),batch);
  assert.equal(f.records.size,3); assert.equal(storeWrites(f).length,3);
  assert.deepEqual(await f.store.getBatch(storeActor,batch.id),batch);
  assert.equal(await f.store.getBatch('another-actor',batch.id),null);
  await assert.rejects(f.store.previewBatch(storeActor,{ ...f.batchInput,registrationIds: [2] }),/MAINTENANCE_REQUEST_REUSED/);
  assert.ok(storeWrites(f).every(command => command.text.startsWith('INSERT INTO public.admin_audit_log')));
});
for (const phase of ['second-child','parent','commit','locked']) test('Maintenance batch: all-or-nothing rollback / ' + phase, async () => {
  const f = batchStoreFixture();
  if (phase === 'second-child') f.failSecondChild = true;
  if (phase === 'parent') f.failAt = /^INSERT INTO public\.admin_audit_log.*'router_maintenance_batch_preview'/;
  if (phase === 'commit') f.failAt = /^COMMIT$/;
  if (phase === 'locked') f.registrationLock = false;
  await assert.rejects(f.store.previewBatch(storeActor,f.batchInput),/PRIVATE_STORE_FAILURE|MAINTENANCE_OPERATION_IN_PROGRESS/);
  assert.equal(f.records.size,0); assert.equal(f.commands.at(-1).text,'ROLLBACK'); assert.equal(f.releases.at(-1),true);
});
test('Maintenance batch: duplicate selection and invalid actor reject before acquiring a connection', async () => {
  const f = batchStoreFixture();
  await assert.rejects(f.store.previewBatch(storeActor,{ ...f.batchInput,registrationIds: [2,2] }),/ROUTER_BATCH_STATE_INVALID/);
  await assert.rejects(f.store.previewBatch('system:worker',f.batchInput),/MAINTENANCE_ACTOR_INVALID/); assert.equal(f.acquisitions,0);
});
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance batch confirmation: atomic acceptance and replay without redispatch / ' + action, async () => {
  const f = batchStoreFixture(action), preview = await f.store.previewBatch(storeActor,f.batchInput);
  const accepted = await f.store.confirmBatch(storeActor,storeApproval(preview));
  assert.equal(accepted.confirmed,true); assert.equal(accepted.canConfirm,false);
  assert.ok(accepted.jobs.every(job => job.confirmed && job.status === 'execution_pending'));
  const writes = storeWrites(f).length; assert.equal(writes,5);
  assert.deepEqual(await f.store.confirmBatch(storeActor,storeApproval(preview)),accepted);
  assert.equal(storeWrites(f).length,writes);
  await assert.rejects(f.store.cancelBatch(storeActor,preview.id),/MAINTENANCE_ALREADY_CONFIRMED/);
  assert.ok(f.commands.some(command => command.text.includes("action='router_maintenance_batch_preview'") && command.text.endsWith('FOR UPDATE')));
});
for (const kind of ['digest','text','unconfirmed','foreign','expired','changed-second','second-update','commit']) test('Maintenance batch confirmation: rejects or rolls back the entire selection / ' + kind, async () => {
  const f = batchStoreFixture(), preview = await f.store.previewBatch(storeActor,f.batchInput), approval = storeApproval(preview);
  if (kind === 'digest') approval.digest = 'cd'.repeat(32);
  if (kind === 'text') approval.confirmationText += '!';
  if (kind === 'unconfirmed') approval.confirmed = false;
  if (kind === 'expired') f.now = preview.jobs[0].expiresAt;
  if (kind === 'changed-second') f.databaseFor(3)[0][0].registration_version = 'changed';
  if (kind === 'second-update') f.zeroConfirmationId = preview.jobs[1].id;
  if (kind === 'commit') f.failAt = /^COMMIT$/;
  await assert.rejects(f.store.confirmBatch(kind === 'foreign' ? 'another-actor' : storeActor,approval),/MAINTENANCE_CONFIRMATION_INVALID|MAINTENANCE_PREVIEW_NOT_FOUND|MAINTENANCE_PREVIEW_NOT_CONFIRMABLE|MAINTENANCE_PLAN_CHANGED|MAINTENANCE_CONFIRMATION_UNCONFIRMED|PRIVATE_STORE_FAILURE/);
  assert.ok(preview.jobs.every(job => f.records.get(job.id).action === 'router_maintenance_preview' && f.records.get(job.id).metadata_json.state === 'awaiting_confirmation'));
});
test('Maintenance batch cancellation: all unconfirmed targets cancel once and cannot be confirmed afterwards', async () => {
  const f = batchStoreFixture(), preview = await f.store.previewBatch(storeActor,f.batchInput);
  const cancelled = await f.store.cancelBatch(storeActor,preview.id); assert.ok(cancelled.jobs.every(job => job.status === 'cancelled'));
  const writes = storeWrites(f).length; assert.deepEqual(await f.store.cancelBatch(storeActor,preview.id),cancelled); assert.equal(storeWrites(f).length,writes);
  await assert.rejects(f.store.confirmBatch(storeActor,storeApproval(preview)),/MAINTENANCE_PREVIEW_NOT_CONFIRMABLE/);
});
test('Maintenance batch cancellation: failed commit leaves every preview unchanged', async () => {
  const f = batchStoreFixture(), preview = await f.store.previewBatch(storeActor,f.batchInput); f.failAt = /^COMMIT$/;
  await assert.rejects(f.store.cancelBatch(storeActor,preview.id),/PRIVATE_STORE_FAILURE/);
  assert.ok(preview.jobs.every(job => f.records.get(job.id).metadata_json.state === 'awaiting_confirmation'));
});
const storeApproval = job => ({ id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true });
const storeWrites = f => f.commands.filter(command => /^(INSERT|UPDATE|DELETE)\b/.test(command.text));

for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance store: preview replay and exact confirmation persist one intent, never guest writes / ' + action, async () => {
  const f = maintenanceStoreFixture(action);
  assert.equal(f.acquisitions, 0);
  const job = await f.store.preview(storeActor, f.input);
  assert.equal(job.status, 'awaiting_confirmation'); assert.equal(job.confirmed, false); assert.equal(job.canConfirm, true);
  assert.equal(job.requestId, f.input.requestId.toLowerCase());
  assert.deepEqual(await f.store.preview(storeActor, { ...f.input, requestId: f.input.requestId.toLowerCase() }), job);
  assert.equal(f.records.size, 1); assert.equal(storeWrites(f).length, 1);
  const accepted = await f.store.confirm(storeActor, storeApproval(job));
  assert.equal(accepted.status, 'execution_pending'); assert.equal(accepted.confirmed, true); assert.equal(accepted.canConfirm, false);
  assert.deepEqual(await f.store.confirm(storeActor, storeApproval(job)), accepted);
  assert.equal(storeWrites(f).length, 2); assert.ok(storeWrites(f).every(value => /^(INSERT INTO|UPDATE) public\.admin_audit_log/.test(value.text)));
  await assert.rejects(f.store.cancel(storeActor, job.id), /MAINTENANCE_ALREADY_CONFIRMED/);
  assert.equal(f.records.get(job.id).metadata_json.state, 'execution_pending');
});
for (const actor of [null,'',' ','system:worker','bad\nactor','x'.repeat(257)]) test('Maintenance store: invalid actor stops before acquiring a connection / ' + JSON.stringify(actor), async () => {
  const f = maintenanceStoreFixture();
  for (const work of [() => f.store.get(actor), () => f.store.preview(actor, f.input),
    () => f.store.confirm(actor, { id: '1', digest: 'ab'.repeat(32), confirmationText: 'fixture', confirmed: true }), () => f.store.cancel(actor,'1')]) {
    await assert.rejects(work(), /MAINTENANCE_ACTOR_INVALID/);
  }
  assert.equal(f.acquisitions, 0);
});
for (const selection of [{ id: '0' }, { id: '9223372036854775808' }, { requestId: 'invalid' }, { id: '1', requestId: 'abcdef12-1111-4111-8111-111111111111' }]) test('Maintenance store: invalid lookup stops before acquiring a connection / ' + JSON.stringify(selection), async () => {
  const f = maintenanceStoreFixture(); await assert.rejects(f.store.get(storeActor,selection), /MAINTENANCE_SELECTION_INVALID/);
  assert.equal(f.acquisitions, 0);
});
for (const change of [{ action: 'delete_database' }, { registrationId: 3 }]) test('Maintenance store: request key cannot be reused for another selection / ' + JSON.stringify(change), async () => {
  const f = maintenanceStoreFixture(); await f.store.preview(storeActor,f.input);
  await assert.rejects(f.store.preview(storeActor,{ ...f.input, ...change }), /MAINTENANCE_REQUEST_REUSED/);
  assert.equal(f.records.size, 1); assert.equal(storeWrites(f).length, 1);
});
for (const kind of ['registration','request','absent']) test('Maintenance store: unavailable registration or request lock prevents preview writes / ' + kind, async () => {
  const f = maintenanceStoreFixture();
  if (kind === 'registration') f.registrationLock = false;
  if (kind === 'request') f.requestLock = false;
  if (kind === 'absent') f.registrationExists = false;
  await assert.rejects(f.store.preview(storeActor,f.input), /MAINTENANCE_(OPERATION_IN_PROGRESS|REQUEST_IN_PROGRESS|REGISTRATION_NOT_FOUND)/);
  assert.equal(f.records.size, 0); assert.equal(storeWrites(f).length, 0);
  assert.equal(f.commands.at(-1).text, 'ROLLBACK'); assert.deepEqual(f.releases,[true]);
});
for (const kind of ['digest','text','unconfirmed']) test('Maintenance store: exact confirmation is mandatory / ' + kind, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input), input = storeApproval(job);
  if (kind === 'digest') input.digest = 'cd'.repeat(32);
  if (kind === 'text') input.confirmationText += '!';
  if (kind === 'unconfirmed') input.confirmed = false;
  await assert.rejects(f.store.confirm(storeActor,input), /MAINTENANCE_CONFIRMATION_INVALID/);
  assert.equal(f.records.get(job.id).action, 'router_maintenance_preview'); assert.equal(storeWrites(f).length, 1);
});
test('Maintenance store: another actor cannot read, confirm or cancel a preview', async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  assert.equal(await f.store.get('another-actor',{ id: job.id }), null);
  await assert.rejects(f.store.confirm('another-actor',storeApproval(job)), /MAINTENANCE_PREVIEW_NOT_FOUND/);
  await assert.rejects(f.store.cancel('another-actor',job.id), /MAINTENANCE_PREVIEW_NOT_FOUND/);
  assert.equal(storeWrites(f).length, 1);
});
test('Maintenance store: cancellation is idempotent and cancelled preview cannot be confirmed', async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  const cancelled = await f.store.cancel(storeActor,job.id);
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.canConfirm, false);
  assert.deepEqual(await f.store.cancel(storeActor,job.id), cancelled);
  await assert.rejects(f.store.confirm(storeActor,storeApproval(job)), /MAINTENANCE_PREVIEW_NOT_CONFIRMABLE/);
  assert.equal(storeWrites(f).length, 2);
});
for (const kind of ['database','expiry','evidence']) test('Maintenance store: confirmation revalidates database, approval lifetime and router evidence / ' + kind, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  if (kind === 'database') f.database[0][0].registration_version = 'v2';
  if (kind === 'expiry') { f.now = job.expiresAt; f.evidence.checkedAt = f.now; }
  if (kind === 'evidence') f.evidence.checkedAt = f.now - 120000;
  await assert.rejects(f.store.confirm(storeActor,storeApproval(job)), /MAINTENANCE_(PLAN_CHANGED|EVIDENCE_INVALID)/);
  assert.equal(f.records.get(job.id).action, 'router_maintenance_preview'); assert.equal(storeWrites(f).length, 1);
});
for (const status of ['execution_pending','executing','needs_review']) test('Maintenance store: already confirmed work blocks another preview / ' + status, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  await f.store.confirm(storeActor,storeApproval(job)); f.records.get(job.id).metadata_json.state = status;
  await assert.rejects(f.store.preview(storeActor,{ ...f.input, requestId: '22222222-2222-4222-8222-222222222222' }), /MAINTENANCE_OPERATION_IN_PROGRESS/);
  assert.equal(f.records.size, 1);
});
test('Maintenance store: executor disabled prevents confirmation before any connection acquisition', async () => {
  const f = maintenanceStoreFixture('restore_router',false);
  await assert.rejects(f.store.confirm(storeActor,{ id: '1', digest: 'ab'.repeat(32), confirmationText: 'fixture', confirmed: true }), /MAINTENANCE_EXECUTOR_UNAVAILABLE/);
  assert.equal(f.acquisitions, 0);
});
test('Maintenance store: public projection hides internal plan fields and returns detached devices', async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  assert.equal(Object.hasOwn(job,'actor'), false); assert.equal(Object.hasOwn(job,'databaseVersion'), false); assert.equal(Object.hasOwn(job,'stateDigest'), false);
  assert.deepEqual(Object.keys(job.effects[0]).sort(), ['deviceId','effect','username']);
  job.deviceIds.push(999); job.effects[0].username = 'changed';
  const read = await f.store.get(storeActor,{ id: job.id });
  assert.deepEqual(read.deviceIds,[24]); assert.equal(read.effects[0].username,name);
});
for (const kind of ['completed','expired']) test('Maintenance store: default workspace omits old receipts but explicit ID retains them / ' + kind, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  if (kind === 'completed') { await f.store.confirm(storeActor,storeApproval(job)); f.records.get(job.id).metadata_json.state = 'succeeded'; }
  else f.now = job.expiresAt;
  assert.equal(await f.store.get(storeActor), null);
  const read = await f.store.get(storeActor,{ id: job.id });
  assert.equal(read.status, kind === 'completed' ? 'succeeded' : 'expired'); assert.equal(read.canConfirm,false);
});
for (const kind of ['schema','state','plan-actor']) test('Maintenance store: malformed stored records reject / ' + kind, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input), data = f.records.get(job.id).metadata_json;
  if (kind === 'schema') data.schemaVersion = 99;
  if (kind === 'state') data.state = 'unknown';
  if (kind === 'plan-actor') data.plan.actor = 'another-actor';
  await assert.rejects(f.store.get(storeActor,{ id: job.id }), /MAINTENANCE_STORED_JOB_INVALID/);
  assert.equal(f.releases.at(-1),true);
});
for (const phase of ['begin','insert','commit','rollback']) test('Maintenance store: failed preview never commits and discards the client / ' + phase, async () => {
  const f = maintenanceStoreFixture();
  f.failAt = phase === 'begin' ? /^BEGIN$/ : phase === 'commit' ? /^COMMIT$/ : /^INSERT /;
  f.failRollback = phase === 'rollback';
  await assert.rejects(f.store.preview(storeActor,f.input), /PRIVATE_STORE_FAILURE/);
  assert.equal(f.records.size,0); assert.equal(f.commands.at(-1).text,'ROLLBACK'); assert.deepEqual(f.releases,[true]);
});
for (const kind of ['commit','conditional-update','locked-reread']) test('Maintenance store: unsuccessful confirmation cannot persist an accepted intent / ' + kind, async () => {
  const f = maintenanceStoreFixture(), job = await f.store.preview(storeActor,f.input);
  if (kind === 'commit') f.failAt = /^COMMIT$/;
  if (kind === 'conditional-update') f.zeroConfirmation = true;
  if (kind === 'locked-reread') f.onLockedRead = draft => { draft.get(job.id).metadata_json.plan.confirmationText += '!'; };
  await assert.rejects(f.store.confirm(storeActor,storeApproval(job)), /PRIVATE_STORE_FAILURE|MAINTENANCE_CONFIRMATION_UNCONFIRMED|MAINTENANCE_PLAN_CHANGED/);
  assert.equal(f.records.get(job.id).action,'router_maintenance_preview');
  assert.equal(f.records.get(job.id).metadata_json.state,'awaiting_confirmation'); assert.equal(f.releases.at(-1),true);
});
test('Maintenance store: acquisition timeout discards a late connection without querying it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolve; const releases = [], queries = [];
  const store = createRouterMaintenanceStore({ pool: { connect: () => new Promise(done => { resolve = done; }) } });
  const rejected = assert.rejects(store.get(storeActor), /MAINTENANCE_CONNECTION_TIMEOUT/);
  t.mock.timers.tick(5000); await rejected;
  resolve({ release(value) { releases.push(value); }, async query(command) { queries.push(command); return { rows: [] }; } });
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(releases,[true]); assert.equal(queries.length,0);
});


const maintenanceHttpBase = '/api/maintenance/router-maintenance';
const maintenanceHttpOrigin = 'https://admin.test.invalid';
const maintenanceHttpPreview = { requestId: 'abcdef12-1111-4111-8111-111111111111', action: 'restore_router', registrationId: 2 };
const maintenanceHttpConfirm = { id: '1', digest: 'ab'.repeat(32), confirmationText: 'fixture', confirmed: true };
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance batch HTTP: exact selection, acceptance, replay and read-only status / ' + action, async () => {
  await withMaintenanceHttp(async f => {
    const preview = await f.request('POST','/batch/preview',f.batchInput); assert.equal(preview.statusCode,200,preview.body); maintenanceNoStore(preview);
    const batch = preview.json().batch; assert.deepEqual(batch.registrationIds,[2,3]); assert.equal(batch.jobs.length,2); assert.equal(batch.canConfirm,true); assert.equal(batch.confirmed,false);
    const accepted = await f.request('POST','/batch/confirm',storeApproval(batch)); assert.equal(accepted.statusCode,202,accepted.body); assert.equal(accepted.json().batch.confirmed,true);
    assert.equal((await f.request('POST','/batch/confirm',storeApproval(batch))).statusCode,202); assert.equal(storeWrites(f).length,5);
    const writes = storeWrites(f).length;
    for (const method of ['GET','HEAD']) { const read = await f.request(method,'/batch?id=' + batch.id); assert.equal(read.statusCode,200,read.body); maintenanceNoStore(read); if (method === 'HEAD') assert.equal(read.body,''); }
    assert.equal(storeWrites(f).length,writes);
    const foreign = await f.request('GET','/batch?id=' + batch.id,undefined,{ 'x-forwarded-user': 'another-actor' }); assert.equal(foreign.statusCode,200); assert.equal(foreign.json().batch,null);
    assert.equal((await f.request('POST','/batch/cancel',{ id: batch.id, confirmed: true })).statusCode,409);
    assert.ok(storeWrites(f).every(command => /^(INSERT INTO|UPDATE) public\.admin_audit_log/.test(command.text)));
  }, { action, batch: true });
});
test('Maintenance batch HTTP: cancellation is explicit and idempotent', async () => {
  await withMaintenanceHttp(async f => {
    const batch = (await f.request('POST','/batch/preview',f.batchInput)).json().batch;
    for (let index = 0; index < 2; index++) { const cancelled = await f.request('POST','/batch/cancel',{ id: batch.id, confirmed: true }); assert.equal(cancelled.statusCode,200,cancelled.body); assert.ok(cancelled.json().batch.jobs.every(job => job.status === 'cancelled')); }
    assert.equal(storeWrites(f).length,5); assert.equal((await f.request('POST','/batch/confirm',storeApproval(batch))).statusCode,409);
  }, { batch: true });
});
for (const phase of ['preview','confirm','cancel']) for (const [changes,status] of [[{ origin: null },403],[{ origin: 'https://foreign.test.invalid' },403],[{ 'sec-fetch-site': 'cross-site' },403],[{ 'x-guest-admin-action': 'preview-router-maintenance' },403],[{ 'content-type': 'text/plain' },415]]) test('Maintenance batch HTTP: unsafe headers stop before SQL / ' + phase + '/' + JSON.stringify(changes), async () => {
  await withMaintenanceHttp(async f => { const body = phase === 'preview' ? f.batchInput : phase === 'confirm' ? maintenanceHttpConfirm : { id: '1', confirmed: true }; const reply = await f.request('POST','/batch/' + phase,body,changes); assert.equal(reply.statusCode,status,reply.body); maintenanceNoStore(reply); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const ids of [[],[2,2],['2'],[0],[2147483648],Array.from({ length: 26 },(_,i) => i + 1)]) test('Maintenance batch HTTP: invalid or excessive selection never reaches SQL / ' + JSON.stringify(ids), async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/batch/preview',{ ...f.batchInput, registrationIds: ids }); assert.equal(reply.statusCode,400,reply.body); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const phase of ['preview','confirm','cancel']) test('Maintenance batch HTTP: locked session and non-POST requests cannot mutate / ' + phase, async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/batch/' + phase,{}); assert.equal(reply.statusCode,403,reply.body); assert.equal(f.acquisitions,0); }, { batch: true, locked: true });
  await withMaintenanceHttp(async f => { for (const method of ['GET','HEAD']) assert.equal((await f.request(method,'/batch/' + phase)).statusCode,404); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const suffix of ['/batch','/batch?id=0','/batch?id=1&id=2','/batch?id=1&actor=other','/batch?requestId=invalid','/batch?id=1&requestId=abcdef12-1111-4111-8111-111111111111','/batch?requestId=abcdef12-1111-4111-8111-111111111111&requestId=22222222-2222-4222-8222-222222222222']) test('Maintenance batch HTTP: ambiguous status selection rejects before SQL / ' + suffix, async () => {
  await withMaintenanceHttp(async f => { assert.equal((await f.request('GET',suffix)).statusCode,400); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const phase of ['confirm','cancel']) for (const body of [{ ...maintenanceHttpConfirm, confirmed: false },{ ...maintenanceHttpConfirm, actor: 'other' }]) test('Maintenance batch HTTP: malformed confirmation or cancellation rejects / ' + phase + '/' + JSON.stringify(body), async () => {
  await withMaintenanceHttp(async f => { assert.equal((await f.request('POST','/batch/' + phase,body)).statusCode,400); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const [phase,limit] of [['preview',2048],['confirm',8192],['cancel',1024]]) test('Maintenance batch HTTP: bounded request bodies / ' + phase, async () => {
  await withMaintenanceHttp(async f => { assert.equal((await f.request('POST','/batch/' + phase,{ blob: 'x'.repeat(limit + 1) })).statusCode,413); assert.equal(f.acquisitions,0); }, { batch: true });
});
for (const enabled of [false,undefined]) test('Maintenance batch HTTP: execution stays disabled unless explicitly enabled / ' + String(enabled), async () => {
  await withMaintenanceHttp(async f => { for (const [phase,body] of [['preview',f.batchInput],['confirm',maintenanceHttpConfirm]]) assert.equal((await f.request('POST','/batch/' + phase,body)).statusCode,503); assert.equal(f.acquisitions,0); }, { batch: true, direct: true, executionEnabled: enabled });
});
test('Maintenance batch HTTP: request key lookup is owner-bound, normalized and read-only for GET and HEAD', async () => {
  await withMaintenanceHttp(async f => {
    const preview = await f.request('POST','/batch/preview',f.batchInput); assert.equal(preview.statusCode,200,preview.body);
    const batch = preview.json().batch, writes = storeWrites(f).length, before = f.commands.length;
    for (const method of ['GET','HEAD']) {
      const read = await f.request(method,'/batch?requestId=' + f.batchInput.requestId.toUpperCase());
      assert.equal(read.statusCode,200,read.body); maintenanceNoStore(read);
      if (method === 'HEAD') assert.equal(read.body,''); else assert.deepEqual(read.json().batch,batch);
    }
    assert.equal(storeWrites(f).length,writes);
    assert.equal(f.commands.slice(before).filter(command => /^(INSERT|UPDATE|DELETE)\b/.test(command.text)).length,0);
    assert.ok(batch.jobs.every(job => f.records.get(job.id).metadata_json.state === 'awaiting_confirmation'));
    for (const [key,headers] of [[f.batchInput.requestId,{ 'x-forwarded-user': 'another-actor' }],['22222222-2222-4222-8222-222222222222',{}]]) {
      const read = await f.request('GET','/batch?requestId=' + key,undefined,headers);
      assert.equal(read.statusCode,200,read.body); assert.equal(read.json().batch,null); maintenanceNoStore(read);
    }
    assert.equal(storeWrites(f).length,writes); assert.equal(f.records.size,3);
  }, { batch: true });
});
test('Maintenance batch HTTP: failed request key lookup is unavailable, not an empty successful result', async () => {
  await withMaintenanceHttp(async f => {
    f.failAt = /^SELECT id::text FROM public\.admin_audit_log WHERE/;
    const read = await f.request('GET','/batch?requestId=' + f.batchInput.requestId);
    assert.equal(read.statusCode,503,read.body); assert.equal(read.json().code,'MAINTENANCE_REQUEST_UNCONFIRMED');
    assert.doesNotMatch(read.body,/PRIVATE_|SELECT |stack/); assert.equal(Object.hasOwn(read.json(),'batch'),false);
    assert.equal(storeWrites(f).length,0); assert.equal(f.releases.at(-1),true);
  }, { batch: true });
});
async function withMaintenanceHttp(run, options = {}) {
  const env = { ADMIN_LOGIN_USER: 'test', ADMIN_LOGIN_PASSWORD: 'test-fixture-not-a-real-password', ADMIN_AUTH_MODE: options.authMode ?? 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user',
    ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24', ADMIN_PUBLIC_ORIGIN: maintenanceHttpOrigin };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key,process.env[key]]));
  Object.assign(process.env,env);
  const app = Fastify({ logger: false, trustProxy: false }), f = options.batch ? batchStoreFixture(options.action ?? 'restore_router') : maintenanceStoreFixture(options.action ?? 'restore_router');
  const cookies = new Map();
  try {
    app.addHook('onRequest', async (_request,reply) => {
      reply.header('Cache-Control','no-store, no-cache, must-revalidate, private'); reply.header('Pragma','no-cache'); reply.header('Expires','0');
    });
    await app.register(rateLimit, { global: false, hook: 'preHandler', max: 10, timeWindow: '1 minute',
      keyGenerator: request => getRequestActor(request.headers).subject ?? request.ip });
    registerAdminAuthGuard(app);
    if (options.direct) registerRouterMaintenanceRoutes(app, { pool: f.pool, executionEnabled: options.executionEnabled,
      authorize: options.authorize ?? (() => true), now: () => f.now });
    else registerGodmodeRoutes(app, { pool: f.pool, now: () => f.now,
      credentials: { enabled: options.credentialsEnabled !== false, async verify(value) { return value === 'HTTP_FIXTURE_ONLY_PASSWORD'; } } });
    await app.ready();
    f.cookieFor = async actor => {
      if (options.direct || options.locked || options.credentialsEnabled === false || options.authMode === 'none' || typeof actor !== 'string' || !actor) return null;
      if (cookies.has(actor)) return cookies.get(actor);
      const reply = await app.inject({ method: 'POST', url: '/api/maintenance/godmode/unlock', remoteAddress: '192.0.2.10',
        headers: { 'x-forwarded-user': actor, origin: maintenanceHttpOrigin, 'content-type': 'application/json', 'x-guest-admin-action': 'godmode-unlock' },
        payload: { password: 'HTTP_FIXTURE_ONLY_PASSWORD' } });
      assert.equal(reply.statusCode,200,reply.body);
      const issued = String(reply.headers['set-cookie']); assert.match(issued,/HttpOnly/); assert.match(issued,/Secure/); assert.match(issued,/SameSite=Strict/);
      const cookie = issued.split(';',1)[0]; cookies.set(actor,cookie); return cookie;
    };
    f.request = async (method = 'GET', suffix = '', body, changes = {}, peer = '192.0.2.10') => {
      const headers = { 'x-forwarded-user': storeActor,
        ...(method === 'POST' ? { origin: maintenanceHttpOrigin, 'content-type': 'application/json', 'x-guest-admin-action': suffix.startsWith('/batch/') ? suffix.split('/').at(-1) + '-router-maintenance-batch' : suffix.slice(1) + '-router-maintenance' } : {}), ...changes };
      for (const key of Object.keys(headers)) if (headers[key] === null) delete headers[key];
      if (!Object.hasOwn(headers,'cookie')) { const cookie = await f.cookieFor(headers['x-forwarded-user']); if (cookie) headers.cookie = cookie; }
      return app.inject({ method, url: maintenanceHttpBase + suffix, remoteAddress: peer, headers,
        ...(method === 'POST' ? { payload: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    };
    await run(f);
  } finally {
    try { await app.close(); } finally { for (const [key,value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  }
}
function maintenanceNoStore(reply) { assert.match(String(reply.headers['cache-control']),/no-store/); assert.equal(reply.headers.pragma,'no-cache'); }
for (const action of ['adopt_router','restore_router','delete_database']) test('Maintenance HTTP: production cookie wiring accepts preview and one exact intent / ' + action, async () => {
  await withMaintenanceHttp(async f => {
    const preview = await f.request('POST','/preview',f.input); assert.equal(preview.statusCode,200,preview.body); maintenanceNoStore(preview);
    const job = preview.json().job; assert.equal(job.status,'awaiting_confirmation'); assert.equal(job.confirmed,false);
    assert.deepEqual(preview.json().actions,['adopt_router','restore_router','delete_database']);
    const accepted = await f.request('POST','/confirm',storeApproval(job)); assert.equal(accepted.statusCode,202,accepted.body);
    assert.equal(accepted.json().job.status,'execution_pending'); assert.equal(accepted.json().job.confirmed,true);
    assert.equal((await f.request('POST','/confirm',storeApproval(job))).statusCode,202);
    assert.equal(storeWrites(f).length,2); assert.ok(storeWrites(f).every(value => /public\.admin_audit_log/.test(value.text)));
    const cancel = await f.request('POST','/cancel',{ id: job.id, confirmed: true }); assert.equal(cancel.statusCode,409);
    assert.equal(cancel.json().code,'MAINTENANCE_ALREADY_CONFIRMED');
    assert.equal((await f.request('GET','?id=' + job.id)).json().job.status,'execution_pending');
  }, { action });
});
test('Maintenance HTTP: GET and HEAD are read-only, no-store and do not confirm a preview', async () => {
  await withMaintenanceHttp(async f => {
    const job = (await f.request('POST','/preview',f.input)).json().job;
    const count = storeWrites(f).length;
    for (const method of ['GET','HEAD']) { const reply = await f.request(method,'?id=' + job.id); assert.equal(reply.statusCode,200); maintenanceNoStore(reply); if (method === 'HEAD') assert.equal(reply.body,''); }
    assert.equal(storeWrites(f).length,count); assert.equal(f.records.get(job.id).metadata_json.state,'awaiting_confirmation');
    assert.equal((await f.request('GET','?requestId=' + f.input.requestId)).json().job.id,job.id);
  });
});
test('Maintenance HTTP: cancellation is explicit and idempotent without any confirmation write', async () => {
  await withMaintenanceHttp(async f => {
    const job = (await f.request('POST','/preview',f.input)).json().job;
    for (let index = 0; index < 2; index++) { const reply = await f.request('POST','/cancel',{ id: job.id, confirmed: true }); assert.equal(reply.statusCode,200,reply.body); assert.equal(reply.json().job.status,'cancelled'); }
    assert.equal(storeWrites(f).length,2); assert.ok(storeWrites(f).every(value => !value.text.includes("SET action='router_maintenance_confirmed'")));
  });
});
for (const options of [{ locked: true },{ credentialsEnabled: false }]) test('Maintenance HTTP: no elevation or disabled credentials stop all endpoints before SQL / ' + JSON.stringify(options), async () => {
  await withMaintenanceHttp(async f => {
    for (const [method,suffix,body] of [['GET','',undefined],['POST','/preview',f.input],['POST','/confirm',maintenanceHttpConfirm],['POST','/cancel',{ id: '1', confirmed: true }]]) {
      const reply = await f.request(method,suffix,body); assert.equal(reply.statusCode,403,reply.body); maintenanceNoStore(reply);
    }
    assert.equal(f.acquisitions,0);
  },options);
});
for (const [changes,status] of [[{ origin: null },403],[{ origin: 'https://foreign.test.invalid' },403],
  [{ origin: [maintenanceHttpOrigin,maintenanceHttpOrigin] },403],[{ 'sec-fetch-site': 'cross-site' },403],
  [{ 'x-guest-admin-action': null },403],[{ 'x-guest-admin-action': 'confirm-router-maintenance' },403],
  [{ 'x-guest-admin-action': ['preview-router-maintenance','preview-router-maintenance'] },403],
  [{ 'content-type': 'text/plain' },415],[{ 'content-type': null },415]]) test('Maintenance HTTP: unsafe write headers stop before SQL / ' + JSON.stringify(changes), async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/preview',f.input,changes); assert.equal(reply.statusCode,status,reply.body); maintenanceNoStore(reply); assert.equal(f.acquisitions,0); });
});
for (const kind of ['untrusted','spoofed-peer','missing-identity','system','auth-none']) test('Maintenance HTTP: proxy and identity boundaries stop before SQL / ' + kind, async () => {
  await withMaintenanceHttp(async f => {
    const changes = kind === 'missing-identity' ? { 'x-forwarded-user': '' } : kind === 'system' ? { 'x-forwarded-user': 'system:worker' } : kind === 'spoofed-peer' ? { 'x-forwarded-for': '192.0.2.10' } : {};
    const reply = await f.request('POST','/preview',f.input,changes,['untrusted','spoofed-peer'].includes(kind) ? '203.0.113.10' : '192.0.2.10');
    assert.ok((kind === 'auth-none' ? [403,404] : kind === 'missing-identity' ? [401] : [403]).includes(reply.statusCode),reply.body);
    assert.equal(f.acquisitions,0);
  }, { authMode: kind === 'auth-none' ? 'none' : 'trusted-proxy' });
});
test('Maintenance HTTP: another identity cannot reuse the owners elevation cookie', async () => {
  await withMaintenanceHttp(async f => { const cookie = await f.cookieFor(storeActor); const reply = await f.request('GET','',undefined,{ 'x-forwarded-user': 'other-actor', cookie }); assert.equal(reply.statusCode,403); assert.equal(f.acquisitions,0); });
});
test('Maintenance HTTP: expired elevation rejects before database lookup', async () => {
  await withMaintenanceHttp(async f => { await f.cookieFor(storeActor); f.now += 600000; const reply = await f.request(); assert.equal(reply.statusCode,403); assert.equal(f.acquisitions,0); });
});
for (const suffix of ['?id=0','?id=9223372036854775808','?requestId=invalid','?actor=other','?id=1&id=2','?id=1&requestId=abcdef12-1111-4111-8111-111111111111']) test('Maintenance HTTP: invalid or ambiguous lookup never reaches SQL / ' + suffix, async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('GET',suffix); assert.equal(reply.statusCode,400,reply.body); assert.equal(f.acquisitions,0); });
});
for (const body of [null,[],{}, { ...maintenanceHttpPreview, registrationId: '2' }, { ...maintenanceHttpPreview, registrationId: 2147483648 },
  { ...maintenanceHttpPreview, action: '__proto__' }, { ...maintenanceHttpPreview, requestId: 'invalid' }, { ...maintenanceHttpPreview, actor: 'other' },
  { ...maintenanceHttpPreview, snapshot: {} }]) test('Maintenance HTTP: preview rejects invalid types and browser-supplied authority / ' + JSON.stringify(body), async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/preview',body); assert.equal(reply.statusCode,400,reply.body); assert.equal(f.acquisitions,0); });
});
for (const body of [null,{}, { ...maintenanceHttpConfirm, confirmed: false }, { ...maintenanceHttpConfirm, id: 1 },
  { ...maintenanceHttpConfirm, digest: 'invalid' }, { ...maintenanceHttpConfirm, confirmationText: '' },
  { ...maintenanceHttpConfirm, confirmationText: 'x'.repeat(2001) }, { ...maintenanceHttpConfirm, registrationId: 3 }]) test('Maintenance HTTP: confirmation rejects malformed or extra fields / ' + JSON.stringify(body), async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/confirm',body); assert.equal(reply.statusCode,400,reply.body); assert.equal(f.acquisitions,0); });
});
for (const body of [null,{}, { id: '0', confirmed: true }, { id: '1', confirmed: 'true' }, { id: '1', confirmed: true, action: 'delete_database' }]) test('Maintenance HTTP: cancellation requires only exact ID and explicit true / ' + JSON.stringify(body), async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST','/cancel',body); assert.equal(reply.statusCode,400,reply.body); assert.equal(f.acquisitions,0); });
});
for (const [suffix,limit] of [['/preview',2048],['/confirm',8192],['/cancel',1024]]) test('Maintenance HTTP: body limit stops before SQL / ' + suffix, async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request('POST',suffix,{ blob: 'x'.repeat(limit + 1) }); assert.equal(reply.statusCode,413,reply.body); maintenanceNoStore(reply); assert.equal(f.acquisitions,0); });
});
for (const suffix of ['/preview','/confirm','/cancel']) test('Maintenance HTTP: GET and HEAD cannot invoke mutations / ' + suffix, async () => {
  await withMaintenanceHttp(async f => { for (const method of ['GET','HEAD']) assert.equal((await f.request(method,suffix)).statusCode,404); assert.equal(f.acquisitions,0); });
});
for (const kind of ['missing','locked','stale','credentials','database']) test('Maintenance HTTP: known conflicts and unknown failures have bounded public responses / ' + kind, async () => {
  await withMaintenanceHttp(async f => {
    if (kind === 'missing') f.registrationExists = false;
    if (kind === 'locked') f.registrationLock = false;
    if (kind === 'stale') f.evidence.checkedAt -= 120000;
    if (kind === 'credentials') f.database[1][0].credentials_available = false;
    if (kind === 'database') f.failAt = /^BEGIN$/;
    const reply = await f.request('POST','/preview',f.input);
    const expected = { missing: [404,'MAINTENANCE_REGISTRATION_NOT_FOUND'], locked: [409,'MAINTENANCE_OPERATION_IN_PROGRESS'],
      stale: [409,'MAINTENANCE_EVIDENCE_INVALID'], credentials: [409,'MAINTENANCE_CREDENTIALS_UNAVAILABLE'], database: [503,'MAINTENANCE_REQUEST_UNCONFIRMED'] }[kind];
    assert.equal(reply.statusCode,expected[0],reply.body); assert.equal(reply.json().code,expected[1]); maintenanceNoStore(reply);
    assert.doesNotMatch(reply.body,/PRIVATE_|SELECT |INSERT |stack/); assert.equal(f.records.size,0);
  });
});
for (const enabled of [false,undefined]) test('Maintenance HTTP direct route: execution must be explicitly enabled / ' + String(enabled), async () => {
  await withMaintenanceHttp(async f => {
    const capabilities = await f.request(); assert.equal(capabilities.statusCode,200); assert.equal(capabilities.json().executionEnabled,false); assert.deepEqual(capabilities.json().actions,[]);
    const count = f.acquisitions;
    for (const [suffix,body] of [['/preview',f.input],['/confirm',maintenanceHttpConfirm]]) { const reply = await f.request('POST',suffix,body); assert.equal(reply.statusCode,503); assert.equal(reply.json().code,'MAINTENANCE_EXECUTOR_UNAVAILABLE'); }
    assert.equal(f.acquisitions,count); assert.equal(storeWrites(f).length,0);
  }, { direct: true, executionEnabled: enabled });
});
for (const kind of ['false','truthy','throws']) test('Maintenance HTTP direct route: authorization callback must return exact true / ' + kind, async () => {
  await withMaintenanceHttp(async f => { const reply = await f.request(); assert.equal(reply.statusCode,403); assert.equal(f.acquisitions,0); },
    { direct: true, authorize: () => { if (kind === 'throws') throw new Error('PRIVATE_AUTHORIZATION_FAILURE'); return kind === 'truthy' ? 'yes' : false; } });
});
for (const suffix of ['/preview','/confirm','/cancel']) test('Maintenance HTTP: write budget is per actor, survives IP change and never throttles GET / ' + suffix, async () => {
  await withMaintenanceHttp(async f => {
    const job = suffix === '/preview' ? null : await f.store.preview(storeActor,f.input);
    const body = suffix === '/preview' ? f.input : suffix === '/confirm' ? storeApproval(job) : { id: job.id, confirmed: true };
    for (let index = 0; index < 3; index++) { const reply = await f.request('POST',suffix,body); assert.equal(reply.statusCode,suffix === '/confirm' ? 202 : 200,reply.body); }
    const count = f.acquisitions;
    const limited = await f.request('POST',suffix,body,{},'192.0.2.99'); assert.equal(limited.statusCode,429,limited.body); assert.ok(Number(limited.headers['retry-after']) > 0); assert.equal(f.acquisitions,count);
    const other = await f.request('POST',suffix,body,{ 'x-forwarded-user': 'another-actor' }); assert.equal(other.statusCode,suffix === '/preview' ? 200 : 404,other.body);
    const writes = storeWrites(f).length;
    for (let index = 0; index < 35; index++) assert.equal((await f.request()).statusCode,200);
    assert.equal(storeWrites(f).length,writes);
  });
});
