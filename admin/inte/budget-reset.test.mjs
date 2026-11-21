import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { getRequestActor } from '../dist/admin-prod-src-actor.js';
import { registerGodmodeRoutes, GODMODE_COOKIE_NAME } from '../dist/admin-prod-src-godmode-routes.js';
import { budgetResetBrowserScript } from '../dist/admin-prod-src-html.js';

const origin = 'https://admin.test.invalid';
const password = 'HTTP_TEST_ONLY_GODMODE_PASSWORD';
const url = '/api/maintenance/guest-budgets/reset';
const peer = '127.0.0.1';
const action = 'reset-guest-budgets';

function fakePool(counts = { email: 7, sms: 3 }, fail = false) {
  const statements = [];
  return { statements, async connect() {
    return {
      async query(sql) {
        const text = String(sql);
        statements.push(text);
        if (fail && text.startsWith('DELETE')) throw new Error('db down');
        if (text.includes('email_otp_security_budgets')) return { rowCount: counts.email };
        if (text.includes('sms_otp_security_budgets')) return { rowCount: counts.sms };
        return { rowCount: 0 };
      },
      release() {}
    };
  } };
}

async function withAdmin(run, pool = fakePool()) {
  const values = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user',
    ADMIN_TRUSTED_PROXY_CIDRS: peer + '/32', ADMIN_PUBLIC_ORIGIN: origin };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const app = Fastify({ trustProxy: false, logger: false });
  try {
    await app.register(rateLimit, { global: false, hook: 'preHandler', max: 10, timeWindow: '1 minute',
      keyGenerator: request => getRequestActor(request.headers).subject ?? request.ip });
    registerGodmodeRoutes(app, { credentials: { enabled: true, async verify(value) { return value === password; } },
      now: () => 1000000, pool });
    await app.ready();
    await run(app, pool);
  } finally {
    await app.close();
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}
const headers = (changes = {}) => {
  const value = { 'x-forwarded-user': 'alice', origin, 'content-type': 'application/json', 'x-guest-admin-action': action, ...changes };
  for (const key of Object.keys(value)) if (value[key] === null) delete value[key];
  return value;
};
async function unlock(app) {
  const reply = await app.inject({ method: 'POST', url: '/api/maintenance/godmode/unlock', remoteAddress: peer,
    headers: headers({ 'x-guest-admin-action': 'godmode-unlock' }), payload: { password } });
  assert.equal(reply.statusCode, 200, reply.body);
  return String(reply.headers['set-cookie']).split(';', 1)[0];
}
const reset = (app, cookie, changes = {}, payload = { confirmed: true }) => app.inject({ method: 'POST', url, remoteAddress: peer,
  headers: headers({ ...(cookie ? { cookie } : {}), ...changes }), payload });

test('budget reset: refused without the superadmin unlock and touches no data', async () => {
  await withAdmin(async (app, pool) => {
    const reply = await reset(app, null);
    assert.equal(reply.statusCode, 403, reply.body);
    assert.equal(pool.statements.length, 0);
  });
});

test('budget reset: unlocked superadmin clears both counter tables in one transaction', async () => {
  await withAdmin(async (app, pool) => {
    const reply = await reset(app, await unlock(app));
    assert.equal(reply.statusCode, 200, reply.body);
    assert.deepEqual(reply.json(), { cleared: { email: 7, sms: 3 } });
    const sql = pool.statements.map(text => text.replace(/\s+/g, ' ').trim());
    assert.equal(sql[0], 'BEGIN');
    assert.ok(sql.includes('DELETE FROM public.email_otp_security_budgets'));
    assert.ok(sql.includes('DELETE FROM public.sms_otp_security_budgets'));
    assert.equal(sql.at(-1), 'COMMIT');
  });
});

test('budget reset: needs the exact action header, same origin and explicit confirmation', async () => {
  const cases = [[{ 'x-guest-admin-action': 'other' }, undefined, 403], [{ 'x-guest-admin-action': null }, undefined, 403],
    [{ origin: 'https://evil.invalid' }, undefined, 403], [{ origin: null }, undefined, 403], [{ 'sec-fetch-site': 'cross-site' }, undefined, 403],
    [{}, {}, 400], [{}, { confirmed: false }, 400], [{}, { confirmed: 'true' }, 400], [{}, { confirmed: true, extra: 1 }, 400]];
  for (const [changes, payload, expected] of cases) {
    await withAdmin(async (app, pool) => {
      const reply = await reset(app, await unlock(app), changes, payload ?? { confirmed: true });
      assert.equal(reply.statusCode, expected, JSON.stringify([changes, payload]));
      assert.equal(pool.statements.length, 0);
    });
  }
});

test('budget reset: a database failure rolls back and reports 503', async () => {
  await withAdmin(async (app, pool) => {
    const reply = await reset(app, await unlock(app));
    assert.equal(reply.statusCode, 503, reply.body);
    assert.ok(pool.statements.some(text => text === 'ROLLBACK'));
    assert.ok(!pool.statements.includes('COMMIT'));
  }, fakePool(undefined, true));
});

test('budget reset: browser script needs a second click and sends the action header', () => {
  const script = budgetResetBrowserScript();
  assert.match(script, /M\("budget_reset_confirm"\)/);
  assert.match(script, /'X-Guest-Admin-Action': 'reset-guest-budgets'/);
  assert.match(script, /JSON\.stringify\(\{ confirmed: true \}\)/);
  assert.equal(GODMODE_COOKIE_NAME.length > 0, true);
});
