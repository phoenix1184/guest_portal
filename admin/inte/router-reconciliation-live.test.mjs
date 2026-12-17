import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createLiveRouterReconciliation } from '../dist/admin-prod-src-router-reconciliation-live.js';
import { ROUTER_REFERENCE_INVENTORY_SQL as sql } from '../dist/admin-prod-src-router-reference-inventory.js';

const username = 'guest-2-24-abcdef12';
const commands = ['BEGIN READ ONLY', "SET LOCAL statement_timeout = '10s'", sql, 'COMMIT'];
function env(baseUrl = 'https://router.example.test/rest', extra = {}) {
  return { MIKROTIK_BASE_URL: baseUrl, MIKROTIK_SSL: String(baseUrl.startsWith('https:')),
    MIKROTIK_USERNAME: 'LOCAL_FACTORY_USER', MIKROTIK_PASSWORD: 'LOCAL_FACTORY_PASSWORD', ...extra };
}
function database() {
  const state = { connects: 0, ends: 0, held: false, commands: [], releases: [], error: null,
    rows: [{ registration_id: 2, device_id: 24, mikrotik_username: username, mikrotik_user_id: '*10',
      expected_presence: 'present', source_kind: 'hotspot_login', operation_status: null, reference_valid: true }] };
  const pool = {
    async connect() {
      state.connects++;
      if (state.error) throw state.error;
      state.held = true;
      return {
        async query(command) {
          assert.ok(commands.includes(command.text));
          assert.equal(command.query_timeout, 12000);
          state.commands.push(command.text);
          return { rows: structuredClone(state.rows) };
        },
        release(discard) { state.held = false; state.releases.push(discard); }
      };
    },
    async end() { state.ends++; }
  };
  return { pool, state };
}
async function local(t, options = {}) {
  const db = database();
  const requests = [];
  const server = createServer((request, response) => {
    response.on('error', () => {});
    request.on('error', () => response.destroy());
    request.resume();
    request.on('end', () => {
      requests.push({ path: request.url, held: db.state.held, releases: [...db.state.releases] });
      options.onRequest?.(db.state);
      if (options.status) {
        response.writeHead(options.status); response.end('PRIVATE_FACTORY_ROUTER_FAILURE'); return;
      }
      const field = request.url === '/rest/ip/hotspot/user/print' ? 'name' : 'user';
      response.end(JSON.stringify([{ '.id': '*10', [field]: username }]));
    });
  });
  t.after(() => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/rest`;
  const live = createLiveRouterReconciliation({ pool: db.pool, env: env(baseUrl),
    allowLoopbackTestTransport: true, onFailure: options.onFailure });
  t.after(() => live.service.stop());
  return { ...db, requests, live };
}

test('Live reconciliation factory: absent settings disable the feature and partial settings fail closed', () => {
  const f = database();
  assert.equal(createLiveRouterReconciliation({ pool: f.pool, env: {} }), null);
  assert.throws(() => createLiveRouterReconciliation({ pool: f.pool,
    env: { MIKROTIK_PASSWORD: 'PRIVATE_PARTIAL_CONFIGURATION' } }),
    /^Error: ADMIN_MIKROTIK_CONFIGURATION_INVALID$/);
  assert.equal(f.state.connects, 0);
  assert.equal(f.state.ends, 0);
});

test('Live reconciliation factory: construction stays idle, suppresses HTTP warnings, retains TLS warnings and preserves pool ownership', async () => {
  const f = database();
  for (const [configuration, warning] of [[env(), null],
    [env('http://router.example.test/rest'), null],
    [env(undefined, { MIKROTIK_TLS_INSECURE: 'true' }), /NOT verified/]]) {
    const live = createLiveRouterReconciliation({ pool: f.pool, env: configuration });
    assert.ok(live);
    assert.equal(Object.isFrozen(live), true);
    assert.deepEqual(Object.keys(live), ['service', 'warning']);
    assert.equal(live.service.getStatus().state, 'unknown');
    assert.equal(live.service.getStatus().reason, 'not_checked');
    if (warning === null) assert.equal(live.warning, null); else assert.match(live.warning, warning);
    assert.equal(JSON.stringify(live).includes('LOCAL_FACTORY_PASSWORD'), false);
    assert.equal(JSON.stringify(live).includes('LOCAL_FACTORY_USER'), false);
    await live.service.stop();
  }
  assert.equal(f.state.connects, 0);
  assert.equal(f.state.ends, 0);
  assert.deepEqual(f.state.commands, []);
});

test('Live reconciliation factory: explicit test transport cannot target a non-loopback router', () => {
  const f = database();
  assert.throws(() => createLiveRouterReconciliation({ pool: f.pool, env: env(),
    allowLoopbackTestTransport: true }), /ADMIN_MIKROTIK_TEST_TARGET_INVALID/);
  assert.equal(f.state.connects, 0);
});

test('Live reconciliation factory: complete read-only pipeline releases the database before all router requests', { timeout: 15000 }, async t => {
  const f = await local(t);
  assert.equal(f.state.connects, 0);
  assert.equal(f.requests.length, 0);
  const result = await f.live.service.refresh();
  assert.equal(result.state, 'aligned');
  assert.equal(result.report.rows.length, 1);
  assert.equal(f.state.connects, 2);
  assert.deepEqual(f.state.commands, [...commands, ...commands]);
  assert.deepEqual(f.state.releases, [false, false]);
  assert.deepEqual(f.requests.map(request => request.path),
    ['user', 'active', 'cookie'].map(resource => `/rest/ip/hotspot/${resource}/print`));
  assert.ok(f.requests.every(request => !request.held));
  assert.ok(f.requests.every(request => JSON.stringify(request.releases) === '[false]'));
  assert.equal(JSON.stringify(result).includes('LOCAL_FACTORY_PASSWORD'), false);
  await f.live.service.stop();
  assert.equal(f.state.ends, 0);
});

test('Live reconciliation factory: database failures expose only the phase and never contact the router', { timeout: 15000 }, async t => {
  const notifications = [];
  const f = await local(t, { onFailure: (...args) => notifications.push(args) });
  f.state.error = new Error('PRIVATE_FACTORY_DATABASE_FAILURE');
  const result = await f.live.service.refresh();
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'database_unavailable');
  assert.equal(result.report, null);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.state.commands, []);
  assert.deepEqual(notifications, [['database']]);
  assert.equal(JSON.stringify(result).includes('PRIVATE_FACTORY_DATABASE_FAILURE'), false);
});

test('Live reconciliation factory: router failures remain unknown even when the safe diagnostic callback throws', { timeout: 15000 }, async t => {
  const notifications = [];
  const f = await local(t, { status: 500, onFailure: (...args) => {
    notifications.push(args); throw new Error('PRIVATE_FACTORY_DIAGNOSTIC_FAILURE');
  } });
  const result = await f.live.service.refresh();
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'router_unavailable');
  assert.equal(result.checking, false);
  assert.equal(result.report, null);
  assert.equal(f.state.connects, 1);
  assert.deepEqual(f.state.releases, [false]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(notifications, [['router']]);
  assert.equal(JSON.stringify(result).includes('PRIVATE_FACTORY'), false);
});

test('Live reconciliation factory: inventory changes during real local router reads never report alignment', { timeout: 15000 }, async t => {
  const f = await local(t, { onRequest: state => { state.rows[0].operation_status = 'needs_review'; } });
  const result = await f.live.service.refresh();
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'database_changed_during_check');
  assert.equal(result.report, null);
  assert.equal(result.observations, null);
  assert.equal(f.state.connects, 2);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.state.releases, [false, false]);
});
