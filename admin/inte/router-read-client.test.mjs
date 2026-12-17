import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouterReadClient } from '../dist/admin-prod-src-router-read-client.js';
import { loadRouterReferenceInventory, ROUTER_REFERENCE_INVENTORY_SQL } from '../dist/admin-prod-src-router-reference-inventory.js';
import { createRouterReconciliationService } from '../dist/admin-prod-src-router-reconciliation-service.js';

const sql = ROUTER_REFERENCE_INVENTORY_SQL;
const username = 'guest-2-24-abcdef12';
const row = { registration_id: 2, device_id: 24, mikrotik_username: username,
  mikrotik_user_id: '*10', expected_presence: 'present', source_kind: 'hotspot_login',
  operation_status: null, reference_valid: true };
const commands = ['BEGIN READ ONLY', "SET LOCAL statement_timeout = '10s'", sql, 'COMMIT'];
function fixture(options = {}) {
  const state = { connects: 0, commands: [], releases: [],
    result: { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ ...row }] } };
  const failure = options.failure ?? new Error('READ_CLIENT_TEST_FAILURE');
  const client = {
    async query(command) {
      state.commands.push(command);
      if (state.commands.length === options.failAt) throw failure;
      return command.text === sql ? state.result : { command: command.text, rowCount: 0, oid: 0, fields: [], rows: [] };
    },
    release(discard) { state.releases.push(discard); }
  };
  const pool = { async connect() {
    state.connects++;
    if (options.connectError) throw options.connectError;
    return options.connect ? await options.connect(client) : client;
  } };
  const port = createRouterReadClient(pool,
    options.acquireTimeoutMs === undefined ? {} : { acquireTimeoutMs: options.acquireTimeoutMs });
  return { port, pool, state, failure };
}

test('Router read client: construction is IO-free, immutable and validates acquisition limits', () => {
  const f = fixture();
  assert.equal(f.state.connects, 0);
  assert.deepEqual(f.state.commands, []);
  assert.equal(Object.isFrozen(f.port), true);
  for (const acquireTimeoutMs of [0, -1, 5001, 1.5, NaN, Infinity, '5']) {
    assert.throws(() => fixture({ acquireTimeoutMs }), /^Error: ROUTER_INVENTORY_TIMEOUT_INVALID$/);
  }
  for (const acquireTimeoutMs of [1, 5000]) assert.equal(fixture({ acquireTimeoutMs }).state.connects, 0);
});

test('Router read client: exact inventory runs in a read-only transaction with bounded query configurations', async () => {
  const f = fixture();
  const result = await f.port.query(sql);
  assert.equal(result, f.state.result);
  assert.equal(f.state.connects, 1);
  assert.deepEqual(f.state.commands.map(command => command.text), commands);
  assert.ok(f.state.commands.every(command => command.query_timeout === 12000));
  assert.deepEqual(f.state.releases, [false]);
  await f.port.query(sql);
  assert.equal(f.state.connects, 2);
  assert.deepEqual(f.state.releases, [false, false]);
});

test('Router read client: arbitrary SQL, query objects, callbacks and additional arguments reject before acquisition', async () => {
  const f = fixture();
  let callbacks = 0;
  for (const args of [[], ['SELECT 1'], ['DELETE FROM public.registrations'], [sql + ' '],
    [{ text: sql }], [new String(sql)], [sql, []], [sql, () => { callbacks++; }]]) {
    await assert.rejects(() => f.port.query(...args), /^Error: ROUTER_INVENTORY_QUERY_NOT_ALLOWED$/);
  }
  assert.equal(f.state.connects, 0);
  assert.deepEqual(f.state.commands, []);
  assert.equal(callbacks, 0);
});

test('Router read client: failure in every transaction phase discards the connection without later commands', async () => {
  for (let failAt = 1; failAt <= commands.length; failAt++) {
    const f = fixture({ failAt });
    await assert.rejects(() => f.port.query(sql), error => error === f.failure);
    assert.deepEqual(f.state.commands.map(command => command.text), commands.slice(0, failAt));
    assert.deepEqual(f.state.releases, [true]);
  }
});

test('Router read client: acquisition failures execute no SQL and release no unacquired client', async () => {
  const failure = new Error('SIMULATED_POOL_UNAVAILABLE');
  const f = fixture({ connectError: failure });
  await assert.rejects(() => f.port.query(sql), error => error === failure);
  assert.equal(f.state.connects, 1);
  assert.deepEqual(f.state.commands, []);
  assert.deepEqual(f.state.releases, []);
});

test('Router read client: a client arriving after acquisition timeout is discarded without any SQL', { timeout: 5000 }, async () => {
  let deliver;
  const f = fixture({ acquireTimeoutMs: 5,
    connect: client => new Promise(resolve => { deliver = () => resolve(client); }) });
  await assert.rejects(() => f.port.query(sql), /^Error: ROUTER_INVENTORY_ACQUIRE_TIMEOUT$/);
  assert.deepEqual(f.state.commands, []);
  assert.deepEqual(f.state.releases, []);
  deliver();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state.releases, [true]);
  assert.deepEqual(f.state.commands, []);
});

test('Router read client: inventory loading uses the restricted port and projects only intended data', async () => {
  const f = fixture();
  f.state.result.rows[0].password = 'PRIVATE_READ_CLIENT_COLUMN';
  const inventory = await loadRouterReferenceInventory(f.port);
  assert.equal(inventory.references.length, 1);
  assert.equal(inventory.references[0].username, username);
  assert.equal(JSON.stringify(inventory).includes('PRIVATE_READ_CLIENT_COLUMN'), false);
  assert.deepEqual(f.state.releases, [false]);
  assert.deepEqual(f.state.commands.map(command => command.text), commands);
});

test('Router read client: reconciliation releases its first transaction before contacting the router', async () => {
  const f = fixture();
  let routerCalls = 0;
  const service = createRouterReconciliationService({ database: f.port,
    router: { async snapshot() {
      routerCalls++;
      assert.equal(f.state.connects, 1);
      assert.deepEqual(f.state.releases, [false]);
      assert.deepEqual(f.state.commands.map(command => command.text), commands);
      return { users: [{ id: '*10', username }], sessions: [], cookies: [] };
    } } });
  const result = await service.refresh();
  assert.equal(result.state, 'aligned');
  assert.equal(routerCalls, 1);
  assert.equal(f.state.connects, 2);
  assert.deepEqual(f.state.releases, [false, false]);
  assert.deepEqual(f.state.commands.map(command => command.text), [...commands, ...commands]);
  await service.stop();
});
