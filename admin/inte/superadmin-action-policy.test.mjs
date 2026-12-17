import test from 'node:test';
import assert from 'node:assert/strict';
import { superadminRecoveryActions as actions } from '../dist/admin-prod-src-superadmin-action-policy.js';

async function recoveryHttpFixture(run, options = {}) {
  const { default: Fastify } = await import('fastify');
  const { registerRouterMaintenanceRoutes } = await import('../dist/admin-prod-src-router-maintenance-routes.js');
  const env = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user',
    ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24', ADMIN_PUBLIC_ORIGIN: 'https://admin.test.invalid' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const app = Fastify({ logger: false, trustProxy: false });
  const now = 1700000000000;
  const commands = [], releases = [];
  let connections = 0;
  const pool = { async connect() {
    connections++;
    return { async query(command) {
      const sql = typeof command === 'string' ? command : command.text;
      commands.push(sql);
      if (/^SELECT EXISTS/.test(sql)) {
        if (options.databaseFailure) throw new Error('PRIVATE_RECOVERY_DATABASE_ERROR');
        assert.deepEqual(command.values, [7]);
        return { rows: [{ present: options.database === true }] };
      }
      if (/SELECT status,result_json FROM public.router_reconciliation_jobs/.test(sql)) {
        const row = { username: 'guest-7-8-abcdef12', users: options.router ? [{ id: '*A', username: 'guest-7-8-abcdef12' }] : [], sessions: [], cookies: [] };
        return { rows: [{ status: options.incomplete ? 'running' : 'succeeded', result_json: {
          checking: false, state: 'needs_review', checkedAt: now,
          report: { rows: [], orphans: [row] }
        } }] };
      }
      if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      throw new Error('Unexpected query: historical jobs must not determine applicable actions');
    }, release(discard) { releases.push(discard); } };
  } };
  try {
    registerRouterMaintenanceRoutes(app, { pool, authorize: () => options.authorized !== false,
      executionEnabled: true, now: () => now });
    await app.ready();
    const get = (query = 'registrationId=7', remoteAddress = '192.0.2.10') => app.inject({
      method: 'GET', url: '/api/maintenance/router-maintenance/actions?' + query, remoteAddress,
      headers: { 'x-forwarded-user': 'recovery-fixture' }
    });
    await run({ get, commands, releases, connections: () => connections });
  } finally {
    await app.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('Recovery HTTP: real DB presence and router evidence determine actions, not needs_review history', async () => {
  for (const [database, router, expected] of [
    [false, true, ['import_router', 'delete_router']],
    [true, false, ['restore_router', 'delete_database']],
    [true, true, ['delete_database', 'delete_router', 'delete_both']],
    [false, false, []]
  ]) await recoveryHttpFixture(async f => {
    const reply = await f.get();
    assert.equal(reply.statusCode, 200, reply.body);
    assert.match(String(reply.headers['cache-control']), /no-store/);
    assert.deepEqual(reply.json().applicableActions, expected);
    assert.deepEqual(reply.json().presence, { database: database ? 'present' : 'absent', router: router ? 'present' : 'absent' });
    assert.equal(reply.json().executionEnabled, false);
    assert.equal(reply.json().routerCheckedAt, 1700000000000);
    assert.ok(f.commands.every(sql => !/^(INSERT|UPDATE|DELETE)/i.test(sql)));
    assert.deepEqual(f.releases, [false]);
  }, { database, router });
});
test('Recovery HTTP: no elevation and untrusted peers stop before DB acquisition', async () => {
  await recoveryHttpFixture(async f => {
    assert.equal((await f.get()).statusCode, 403);
    assert.equal(f.connections(), 0);
  }, { authorized: false });
  await recoveryHttpFixture(async f => {
    assert.equal((await f.get('registrationId=7', '203.0.113.10')).statusCode, 403);
    assert.equal(f.connections(), 0);
  });
});
test('Recovery HTTP: malformed or additional selection fields never reach DB', async () => {
  await recoveryHttpFixture(async f => {
    for (const query of ['', 'registrationId=0', 'registrationId=2147483648', 'registrationId=7&override=true', 'registrationId=7&registrationId=8']) {
      assert.equal((await f.get(query)).statusCode, 400);
    }
    assert.equal(f.connections(), 0);
  });
});
test('Recovery HTTP: incomplete router evidence is not treated as absence', async () => {
  await recoveryHttpFixture(async f => {
    const reply = await f.get();
    assert.equal(reply.statusCode, 409);
    assert.equal(reply.json().code, 'MAINTENANCE_EVIDENCE_INVALID');
    assert.equal(reply.json().applicableActions, undefined);
    assert.ok(f.commands.includes('ROLLBACK'));
    assert.deepEqual(f.releases, [true]);
  }, { database: true, incomplete: true });
});
test('Recovery HTTP: dependency failure does not expose private DB errors', async () => {
  await recoveryHttpFixture(async f => {
    const reply = await f.get();
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.includes('PRIVATE_RECOVERY_DATABASE_ERROR'), false);
    assert.ok(f.commands.includes('ROLLBACK'));
    assert.deepEqual(f.releases, [true]);
  }, { databaseFailure: true });
});

const cases = [
  ['absent', 'present', ['import_router', 'delete_router']],
  ['present', 'absent', ['restore_router', 'delete_database']],
  ['present', 'present', ['delete_database', 'delete_router', 'delete_both']],
  ['absent', 'absent', []]
];
for (const [database, router, expected] of cases) {
  test(`Superadmin action matrix: DB ${database}, router ${router}`, () => {
    assert.deepEqual(actions({ database, router }), expected);
  });
  for (const historicalStatus of ['pending', 'running', 'retry_pending', 'needs_review', 'failed', 'succeeded']) {
    test(`Historic ${historicalStatus} cannot change actions: DB ${database}, router ${router}`, () => {
      assert.deepEqual(actions({ database, router, historicalStatus }), expected);
    });
  }
}
test('Deleting only DB retains router import and router deletion', () => {
  assert.deepEqual(actions({ database: 'absent', router: 'present' }), ['import_router', 'delete_router']);
});
test('Deleting only router retains DB restoration and DB deletion', () => {
  assert.deepEqual(actions({ database: 'present', router: 'absent' }), ['restore_router', 'delete_database']);
});
test('Unknown inventory must not be interpreted as absence', () => {
  for (const side of ['present', 'absent', 'unknown']) {
    assert.deepEqual(actions({ database: 'unknown', router: side }), []);
    assert.deepEqual(actions({ database: side, router: 'unknown' }), []);
  }
});
test('Invalid inventory is rejected', () => {
  for (const value of [null, {}, { database: true, router: false }, { database: 'absent', router: 'missing' }]) {
    assert.throws(() => actions(value), /SUPERADMIN_PRESENCE_INVALID/);
  }
});
test('Action lists cannot be mutated across calls', () => {
  const result = actions({ database: 'absent', router: 'present' });
  assert.throws(() => result.push('delete_both'), TypeError);
  assert.deepEqual(actions({ database: 'absent', router: 'present' }), ['import_router', 'delete_router']);
});
