import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouterReconciliationService } from '../dist/admin-prod-src-router-reconciliation-service.js';
import { ROUTER_REFERENCE_INVENTORY_SQL } from '../dist/admin-prod-src-router-reference-inventory.js';

const expiryAt = '2026-11-04T16:55:55.608Z';
for (const [databaseEnd, expiry, expected, operation_status = null] of [[expiryAt, { state: 'valid', expiresAt: expiryAt }, 'matched'], [new Date(expiryAt), { state: 'valid', expiresAt: expiryAt }, 'matched'], [expiryAt, { state: 'valid', expiresAt: '2026-11-03T16:55:55.608Z' }, 'different'], [expiryAt, undefined, 'marker_missing'], [expiryAt, { state: 'invalid', expiresAt: null }, 'marker_invalid'], [null, { state: 'valid', expiresAt: expiryAt }, 'database_missing'], [expiryAt, { state: 'missing', expiresAt: null }, 'marker_missing', 'running']]) {
  test('Endtime service: report and overall status / ' + expected + ' / ' + operation_status + ' / ' + String(databaseEnd), async () => {
    const f = fixture();
    f.state.rows = [row({ database_ends_at: databaseEnd, operation_status })];
    f.state.snapshot = snapshot({ users: [{ ...entry(), ...(expiry ? { expiry } : {}) }] });
    const result = await f.service.refresh();
    assert.equal(result.state, expected === 'matched' ? 'aligned' : 'differences');
    assert.equal(result.report.state, expected === 'matched' ? 'aligned' : 'differences');
    assert.equal(result.report.expiryComparisons[0].comparison.state, expected);
    assert.equal(result.report.expiryComparisons[0].reference.username, name);
    assert.equal(result.report.expiryComparisons[0].comparison.routerEndsAt, expiry?.state === 'valid' ? expiry.expiresAt : null);
  });
}
test('Endtime service: changed DB deadline invalidates the complete comparison', async () => {
  for (const later of ['2026-11-05T16:55:55.608Z', null]) {
    const f = fixture({ readRows: state => [row({ database_ends_at: state.databaseCalls === 1 ? expiryAt : later })] });
    const result = await f.service.refresh();
    assert.equal(result.reason, 'database_changed_during_check');
    assert.equal(result.report, null);
  }
});

const name = 'guest-2-24-abcdef12';
const otherName = 'guest-3-25-deadbeef';
const row = (changes = {}) => ({ registration_id: 2, device_id: 24, mikrotik_username: name,
  mikrotik_user_id: '*10', expected_presence: 'present', source_kind: 'hotspot_login',
  operation_status: null, reference_valid: true, ...changes });
const entry = (id = '*10', username = name) => ({ id, username });
const snapshot = (changes = {}) => ({ users: [entry()], sessions: [], cookies: [], ...changes });
function fixture(options = {}) {
  const state = { time: 1000000, rows: [row()], snapshot: snapshot(), databaseCalls: 0,
    routerCalls: 0, databaseError: null, routerError: null, events: [], failures: [] };
  const service = createRouterReconciliationService({
    database: { async query(sql) {
      assert.equal(sql, ROUTER_REFERENCE_INVENTORY_SQL);
      state.databaseCalls++; state.events.push('database');
      if (state.databaseError) throw state.databaseError;
      return { rows: structuredClone(options.readRows ? await options.readRows(state) : state.rows) };
    } },
    router: { async snapshot() {
      state.routerCalls++; state.events.push('router');
      if (state.routerError) throw state.routerError;
      return options.readRouter ? await options.readRouter(state) : structuredClone(state.snapshot);
    } },
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    now: () => state.time,
    onFailure(error, phase) {
      state.failures.push({ error, phase });
      options.onFailure?.(error, phase);
    }
  });
  return { service, state };
}

test('Router reconciliation service: construction is IO-free and interval bounds reject invalid configuration', async () => {
  const f = fixture();
  assert.deepEqual(f.service.getStatus(), { state: 'unknown', reason: 'not_checked', checkedAt: null,
    lastSuccessfulAt: null, checking: false, report: null, observations: null });
  assert.equal(f.state.databaseCalls, 0);
  assert.equal(f.state.routerCalls, 0);
  for (const intervalMs of [0, 59999, 86400001, 1.5, NaN, Infinity, '60000']) {
    assert.throws(() => fixture({ intervalMs }), /^Error: ROUTER_RECONCILIATION_INTERVAL_INVALID$/);
  }
  for (const intervalMs of [60000, 86400000]) {
    const bounded = fixture({ intervalMs });
    assert.equal(bounded.service.getStatus().state, 'unknown');
    assert.equal(bounded.state.databaseCalls, 0);
    await bounded.service.stop();
  }
});

test('Router reconciliation service: stable checks read database before and after the router', async () => {
  const f = fixture();
  const result = await f.service.refresh();
  assert.deepEqual(f.state.events, ['database', 'router', 'database']);
  assert.equal(result.state, 'aligned');
  assert.equal(result.reason, null);
  assert.equal(result.checkedAt, f.state.time);
  assert.equal(result.lastSuccessfulAt, f.state.time);
  assert.equal(result.checking, false);
  assert.equal(result.report.rows.length, 1);
  assert.equal(result.observations.length, 1);
});

test('Router reconciliation service: changed inventories reject while reordered inventories remain stable', async () => {
  const changed = fixture({ readRows: state => [row({ operation_status: state.databaseCalls === 1 ? null : 'needs_review' })] });
  const rejected = await changed.service.refresh();
  assert.equal(rejected.state, 'unknown');
  assert.equal(rejected.reason, 'database_changed_during_check');
  assert.equal(rejected.lastSuccessfulAt, null);
  assert.equal(rejected.report, null);
  const ordered = fixture({ readRows: state => state.databaseCalls % 2 ? state.rows : [...state.rows].reverse() });
  ordered.state.rows.push(row({ registration_id: 3, device_id: 25, mikrotik_username: otherName, mikrotik_user_id: '*20' }));
  ordered.state.snapshot.users.push(entry('*20', otherName));
  const accepted = await ordered.service.refresh();
  assert.equal(accepted.state, 'aligned');
  assert.equal(accepted.report.rows.length, 2);
});

test('Router reconciliation service: concurrent refreshes coalesce and stop awaits the in-flight read', { timeout: 5000 }, async () => {
  let entered;
  let finish;
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ readRouter: async () => { entered(); return await new Promise(resolve => { finish = resolve; }); } });
  const first = f.service.refresh();
  await started;
  const second = f.service.refresh();
  let stopped = false;
  const stopping = f.service.stop().then(() => { stopped = true; });
  try {
    await Promise.resolve();
    assert.equal(f.service.getStatus().checking, true);
    assert.equal(stopped, false);
    assert.equal(f.state.databaseCalls, 1);
    assert.equal(f.state.routerCalls, 1);
  } finally { finish(snapshot()); }
  const [a, b] = await Promise.all([first, second, stopping]);
  assert.equal(stopped, true);
  assert.equal(f.state.databaseCalls, 2);
  assert.equal(f.state.routerCalls, 1);
  assert.equal(a.state, 'aligned');
  a.report.rows[0].users[0].username = 'changed';
  assert.equal(b.report.rows[0].users[0].username, name);
  assert.equal(f.service.getStatus().report.rows[0].users[0].username, name);
});

test('Router reconciliation service: dependency failures hide old reports, retain timestamps and recover', async () => {
  for (const phase of ['database', 'router']) {
    const f = fixture();
    const good = await f.service.refresh();
    f.state.time += 1000;
    const marker = 'PRIVATE_DEPENDENCY_FAILURE';
    f.state[phase === 'database' ? 'databaseError' : 'routerError'] = new Error(marker);
    const failed = await f.service.refresh();
    assert.equal(failed.state, 'unknown');
    assert.equal(failed.reason, phase + '_unavailable');
    assert.equal(failed.lastSuccessfulAt, good.lastSuccessfulAt);
    assert.equal(failed.checkedAt, f.state.time);
    assert.equal(failed.report, null);
    assert.equal(failed.observations, null);
    assert.equal(JSON.stringify(failed).includes(marker), false);
    assert.equal(f.state.failures.at(-1).phase, phase);
    f.state[phase === 'database' ? 'databaseError' : 'routerError'] = null;
    const recovered = await f.service.refresh();
    assert.equal(recovered.state, 'aligned');
    assert.equal(recovered.lastSuccessfulAt, f.state.time);
  }
});

test('Router reconciliation service: invalid inventory and incomplete snapshots never appear aligned', async () => {
  const badDatabase = fixture();
  badDatabase.state.rows = [row({ reference_valid: false })];
  const a = await badDatabase.service.refresh();
  assert.equal(a.state, 'unknown');
  assert.equal(a.reason, 'database_inventory_invalid');
  assert.equal(badDatabase.state.routerCalls, 0);
  const badAfter = fixture({ readRows: state => [row({ reference_valid: state.databaseCalls === 1 })] });
  assert.equal((await badAfter.service.refresh()).reason, 'database_inventory_invalid');
  const badRouter = fixture();
  badRouter.state.snapshot = { users: [], sessions: [] };
  const b = await badRouter.service.refresh();
  assert.equal(b.state, 'unknown');
  assert.equal(b.reason, 'router_snapshot_invalid');
  assert.equal(b.report, null);
});

test('Router reconciliation service: a pending operation does not hide another guest conflict or an orphan', async () => {
  const pending = fixture();
  pending.state.rows = [row({ source_kind: 'activation', operation_status: 'running', mikrotik_user_id: null })];
  pending.state.snapshot = snapshot({ users: [] });
  const normalProgress = await pending.service.refresh();
  assert.equal(normalProgress.state, 'in_progress');
  assert.equal(normalProgress.report.state, 'differences');
  pending.state.rows.push(row({ registration_id: 3, device_id: 25, mikrotik_username: otherName, mikrotik_user_id: '*20' }));
  assert.equal((await pending.service.refresh()).state, 'differences');
  const orphan = fixture();
  orphan.state.snapshot.users.push(entry('*30', 'guest-8-9-ab12cd34'));
  assert.equal((await orphan.service.refresh()).state, 'differences');
});

test('Router reconciliation service: hard identity conflicts remain visible during running operations', async () => {
  const running = row({ source_kind: 'activation', operation_status: 'running' });
  const cases = [
    { rows: [running], users: [entry('*31'), entry('*10', 'infrastructure-user')] },
    { rows: [running], users: [entry(), entry('*31')] },
    { rows: [running], users: [entry('*0')] },
    { rows: [row({ ...running, mikrotik_username: 'admin' })], users: [entry('*10', 'admin')] },
    { rows: [running, row({ ...running, mikrotik_user_id: '*21' })], users: [entry()] }
  ];
  for (const value of cases) {
    const f = fixture();
    f.state.rows = value.rows;
    f.state.snapshot = snapshot({ users: value.users });
    assert.equal((await f.service.refresh()).state, 'differences');
  }
});

test('Router reconciliation service: unresolved and review states cannot silently become successful cleanup', async () => {
  for (const operation_status of ['needs_review', 'failed', 'succeeded', 'cancelled']) {
    const f = fixture();
    f.state.rows = [row({ expected_presence: 'absent', operation_status })];
    f.state.snapshot = snapshot({ users: [] });
    const result = await f.service.refresh();
    assert.equal(result.report.state, 'aligned');
    assert.equal(result.state, ['needs_review', 'failed'].includes(operation_status) ? 'needs_review' : 'aligned');
  }
  const mixed = fixture();
  mixed.state.rows = [row({ expected_presence: 'absent', operation_status: 'needs_review' }),
    row({ expected_presence: 'absent', operation_status: 'running', source_kind: 'activation' })];
  mixed.state.snapshot = snapshot({ users: [] });
  assert.equal((await mixed.service.refresh()).state, 'needs_review');
});

test('Router reconciliation service: aged reports become stale and manual refresh restores freshness', async () => {
  const f = fixture({ intervalMs: 60000 });
  const good = await f.service.refresh();
  f.state.time += 120000;
  assert.equal(f.service.getStatus().state, 'aligned');
  f.state.time += 1;
  const stale = f.service.getStatus();
  assert.equal(stale.state, 'stale');
  assert.equal(stale.reason, 'stale_result');
  assert.equal(stale.report, null);
  assert.equal(stale.observations, null);
  assert.equal(stale.lastSuccessfulAt, good.lastSuccessfulAt);
  assert.equal((await f.service.refresh()).state, 'aligned');
});

test('Router reconciliation service: explicit timer lifecycle defaults to hourly and never duplicates timers', async () => {
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const handles = [];
  const f = fixture();
  globalThis.setInterval = (callback, delay) => {
    const handle = { callback, delay, active: true, unrefCalls: 0, unref() { this.unrefCalls++; } };
    handles.push(handle);
    return handle;
  };
  globalThis.clearInterval = handle => {
    if (handles.includes(handle)) handle.active = false; else originalClear(handle);
  };
  try {
    f.service.start(); f.service.start();
    assert.equal(handles.length, 1);
    assert.equal(handles[0].delay, 3600000);
    assert.equal(handles[0].unrefCalls, 1);
    await f.service.refresh();
    assert.equal(f.state.routerCalls, 1);
    f.state.time += 3600000;
    if (handles[0].active) handles[0].callback();
    await f.service.refresh();
    assert.equal(f.state.routerCalls, 2);
    await f.service.stop();
    assert.equal(handles[0].active, false);
    f.service.start();
    assert.equal(handles.length, 2);
    await f.service.refresh();
    assert.equal(f.state.routerCalls, 3);
    await f.service.stop();
    assert.equal(handles[1].active, false);
  } finally {
    try { await f.service.stop(); }
    finally { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; }
  }
});

test('Router reconciliation service: failing diagnostics cannot change unknown-state handling or leak errors', async () => {
  const marker = 'PRIVATE_DIAGNOSTIC_ERROR';
  const f = fixture({ onFailure() { throw new Error(marker); } });
  f.state.routerError = new Error('PRIVATE_ROUTER_ERROR');
  const result = await f.service.refresh();
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'router_unavailable');
  assert.equal(result.checking, false);
  assert.equal(f.state.failures.length, 1);
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(JSON.stringify(result).includes('PRIVATE_ROUTER_ERROR'), false);
});
