import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { getRequestActor } from '../dist/admin-prod-src-actor.js';
import { registerGodmodeRoutes, GODMODE_COOKIE_NAME } from '../dist/admin-prod-src-godmode-routes.js';
import { GODMODE_SESSION_TTL_MS, GODMODE_ATTEMPT_WINDOW_MS } from '../dist/admin-prod-src-godmode-sessions.js';

const origin = 'https://admin.test.invalid';
const password = 'HTTP_TEST_ONLY_GODMODE_PASSWORD';
const base = '/api/maintenance/godmode';
const peer = '127.0.0.1';
function headers(action, changes = {}) {
  const value = { 'x-forwarded-user': 'alice', origin, 'content-type': 'application/json',
    'x-guest-admin-action': action, ...changes };
  for (const key of Object.keys(value)) if (value[key] === null) delete value[key];
  return value;
}
function post(app, path, payload, changes = {}, remoteAddress = peer) {
  return app.inject({ method: 'POST', url: base + path, remoteAddress,
    headers: headers(path === '/lock' ? 'godmode-lock' : 'godmode-unlock', changes), payload });
}
function status(app, cookie, user = 'alice', method = 'GET') {
  return app.inject({ method, url: base, remoteAddress: peer,
    headers: { 'x-forwarded-user': user, ...(cookie ? { cookie } : {}) } });
}
function cookieFrom(reply) {
  assert.equal(reply.statusCode, 200, reply.body);
  const value = reply.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  assert.match(value, new RegExp('^' + GODMODE_COOKIE_NAME + '='));
  return value.split(';', 1)[0];
}
async function withPortal(run, options = {}) {
  const values = { ADMIN_LOGIN_USER: 'test', ADMIN_LOGIN_PASSWORD: 'test-fixture-not-a-real-password', ADMIN_AUTH_MODE: options.authMode ?? 'trusted-proxy',
    ADMIN_AUTH_USER_HEADER: 'x-forwarded-user', ADMIN_TRUSTED_PROXY_CIDRS: peer + '/32',
    ADMIN_PUBLIC_ORIGIN: origin };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const lines = [];
  let calls = 0;
  let time = 1000000;
  const stream = new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } });
  const app = Fastify({ trustProxy: false, logger: { level: 'debug', stream },
    logController: new LogController({ disableRequestLogging: true }) });
  try {
    await app.register(rateLimit, { global: false, hook: 'preHandler', max: 10, timeWindow: '1 minute',
      keyGenerator: request => getRequestActor(request.headers).subject ?? request.ip });
    registerGodmodeRoutes(app, { credentials: { enabled: options.enabled ?? true,
      async verify(value) { calls++; return options.verify ? await options.verify(value) : value === password; }
    }, now: () => time, pool: options.pool });
    await app.ready();
    await run(app, { lines, get calls() { return calls; }, advance(ms) { time += ms; } });
  } finally {
    await app.close();
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}

const cleanupGuardEndpoint = '/api/maintenance/router-cleanup';
for (const batchOwned of [false, true]) for (const action of ['confirm', 'cancel']) for (const replay of [false, true]) {
  test(`Cleanup child guard: batch=${batchOwned}, action=${action}, replay=${replay}`, async () => {
    const job = { id: '11111111-1111-4111-8111-111111111111', target_username: 'guest-3-25-deadbeef', status: replay ? action === 'confirm' ? 'execution_pending' : 'cancelled' : 'awaiting_confirmation', plan_digest: 'a'.repeat(64), confirmed_digest: replay && action === 'confirm' ? 'a'.repeat(64) : null, plan_expires_at: new Date(Date.now()+60000), plan_json: { entries: { users: [], sessions: [], cookies: [] } }, batch_owned: batchOwned };
    let mutations = 0;
    const db = { async query(input) { const sql = input.text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT id,target_username')) { assert.match(sql, /AS batch_owned/); return { rows: [{ ...job }] }; }
      assert.match(sql, /UPDATE public\.router_cleanup_jobs AS job/);
      assert.match(sql, /AND NOT \(EXISTS \(SELECT 1 FROM public\.admin_audit_log batch/);
      assert.match(sql, /batch\.metadata_json->'childIds' @> jsonb_build_array\(job\.id::text\)/);
      if (batchOwned || replay) return { rows: [] };
      mutations++; job.status = action === 'confirm' ? 'execution_pending' : 'cancelled';
      if (action === 'confirm') job.confirmed_digest = job.plan_digest;
      return { rows: [{ id: job.id }] };
    } };
    await withPortal(async app => {
      const cookie = cookieFrom(await post(app, '/unlock', { password }));
      const current = await app.inject({ method: 'GET', url: cleanupGuardEndpoint+'?id='+job.id, remoteAddress: peer, headers: { 'x-forwarded-user': 'alice', cookie } });
      assert.equal(current.statusCode, 200, current.body); assert.equal(current.json().job.canConfirm, !batchOwned && !replay); assert.equal(current.json().job.batchOwned, batchOwned);
      const payload = action === 'confirm' ? { id: job.id, username: job.target_username, digest: job.plan_digest, confirmed: true } : { id: job.id, confirmed: true };
      const reply = await app.inject({ method: 'POST', url: cleanupGuardEndpoint+'/'+action, remoteAddress: peer, headers: headers(action+'-router-cleanup', { cookie }), payload });
      assert.equal(reply.statusCode, batchOwned ? 409 : action === 'confirm' && !replay ? 202 : 200, reply.body); assert.equal(mutations, batchOwned || replay ? 0 : 1);
    }, { pool: db });
  }); }
const deletionEndpoint = '/api/maintenance/guest-deletion-takeover';
function deletionDatabase(mode = 'new') {
  const state = { calls: [], locked: true, liveClaim: false, producer: false, stale: false, protected: false, failOn: '', released: 0, batchOwned: false,
    data: { version: '1', guestVersion: 'guest-v1', devices: [25], operation: mode === 'new' ? null : { id: '22222222-2222-4222-8222-222222222222', type: mode, key: 'old-request' }, plan: null, revoked: false } };
  let backup;
  const rows = values => ({ rows: values, rowCount: values.length });
  async function query(input, args = []) {
    const sql = (typeof input === 'string' ? input : input.text).replace(/\s+/g, ' ').trim();
    const values = typeof input === 'string' ? args : input.values ?? [];
    state.calls.push(sql);
    if (sql === 'BEGIN') { backup = structuredClone(state.data); return rows([]); }
    if (sql === 'ROLLBACK') { state.data = backup; return rows([]); }
    if (sql === 'COMMIT' || sql.startsWith('SET LOCAL')) return rows([]);
    if (state.failOn && sql.includes(state.failOn)) throw new Error('SIMULATED_DATABASE_FAILURE');
    if (sql.startsWith("SELECT jsonb_build_object('registration'")) {
      assert.deepEqual(values,[3]);
      for (const table of ['registrations','registration_devices','hotspot_logins']) assert.ok(sql.includes('public.' + table),table);
      return rows([{ value: { registration: { version: state.data.guestVersion, revoked: state.data.revoked }, devices: state.data.devices.map(id => ({ id })), logins: [] } }]);
    }
    if (sql.startsWith("SELECT 1 FROM public.admin_audit_log WHERE action='guest_authoritative_deletion_batch_preview'")) {
      assert.match(sql,/target_type='guest_deletion_batch'/); assert.match(sql,/metadata_json->'childIds' @> jsonb_build_array\(\$1::text\)/);
      assert.equal(values.length,1);
      return rows(state.batchOwned && state.data.plan?.id === values[0] ? [{ present: 1 }] : []);
    }
    if (sql.includes('pg_try_advisory_xact_lock')) return rows([{ locked: state.locked }]);
    if (sql.startsWith('SELECT o.id AS operation_id')) return rows(state.data.operation ? [{ operation_id: state.data.operation.id,
      dispatch_key: state.data.operation.key, operation_type: state.data.operation.type, operation_version: state.data.version, live_claim: state.liveClaim }] : []);
    if (sql.startsWith('SELECT id,access_revocation_operation_id')) return rows([{ id: 3,
      access_revocation_operation_id: state.data.operation?.id ?? null, version: 'registration:' + state.data.version }]);
    if (sql.includes("id::text=split_part")) return rows([]);
    if (sql.startsWith('SELECT 1 FROM public.guest_activation_operations')) return rows(state.producer ? [{ active: 1 }] : []);
    if (sql.startsWith('SELECT id::text,target_id FROM public.admin_audit_log')) return rows([]);
    if (sql.startsWith('SELECT status,result_json FROM public.router_reconciliation_jobs')) {
      const username = 'guest-3-25-deadbeef';
      return rows([{ status: 'succeeded', result_json: { checkedAt: Date.now() - (state.stale ? 180000 : 0), report: { rows: [{
        users: [{ id: state.protected ? '*0' : '*3', username }], sessions: [], cookies: [] }], orphans: [] } } }]);
    }
    if (sql.startsWith('SELECT id FROM public.registration_devices')) return rows(state.data.devices.map(id => ({ id })));
    if (sql.startsWith('INSERT INTO public.admin_audit_log')) {
      state.data.plan = { id: '31', target_id: values[1], actor: values[0], action: 'guest_authoritative_deletion_preview',
        occurred_at: new Date().toISOString(), metadata_json: JSON.parse(values[2]), completion: null };
      return rows([{ id: '31' }]);
    }
    const plan = state.data.plan;
    if (sql.startsWith('SELECT a.id::text,a.target_id')) return rows(plan && plan.actor === values[0] &&
      (values[1] === undefined || values[1] === plan.id || values[1] === plan.metadata_json.requestId) ? [{ ...plan, batch_owned: state.batchOwned }] : []);
    if (sql.startsWith('SELECT metadata_json FROM public.admin_audit_log WHERE id=')) return rows(plan && plan.id === values[0] && plan.actor === values[1] ? [{ metadata_json: plan.metadata_json }] : []);
    if (sql.startsWith('SELECT action,metadata_json FROM public.admin_audit_log')) return rows(plan && plan.id === values[0] && plan.actor === values[1] ? [plan] : []);
    if (sql.startsWith('INSERT INTO public.guest_access_operations')) { state.data.operation = { id: values[0], type: 'delete_guest', key: values[3] }; return rows([]); }
    if (sql.startsWith('INSERT INTO public.guest_access_operation_targets')) return rows([]);
    if (sql.startsWith('UPDATE public.registrations')) { state.data.revoked = true; return rows([]); }
    if (/^UPDATE public\.(email_otps|qr_pairing_sessions|sms_otp_challenges) /.test(sql)) return rows([]);
    if (sql.startsWith('UPDATE public.admin_audit_log SET action=')) { plan.action = 'guest_authoritative_deletion_confirmed'; plan.metadata_json.executionState = 'execution_pending'; return rows([]); }
    if (sql.startsWith('UPDATE public.guest_access_operations SET operation_type=')) { state.data.operation.type = 'delete_guest'; state.data.operation.key = values[2]; return rows([]); }
    throw new Error('UNEXPECTED_MOCK_QUERY: ' + sql);
  }
  return { state, query, async connect() { return { query, release() { state.released++; } }; } };
}
const executableWrites = calls => calls.filter(sql => /^(INSERT INTO public\.guest_access|UPDATE public\.)/.test(sql));
function deletionRequest(app, cookie, action, body, changes = {}) {
  return app.inject({ method: 'POST', url: deletionEndpoint + '/' + action, remoteAddress: peer,
    headers: headers(action === 'preview' ? 'preview-guest-deletion-takeover' : 'confirm-guest-deletion-takeover', { cookie, ...changes }), payload: body });
}
async function deletionPreview(app, cookie) {
  const reply = await deletionRequest(app, cookie, 'preview', { requestId: '11111111-1111-4111-8111-111111111111', registrationId: 3 });
  assert.equal(reply.statusCode, 202, reply.body); return reply.json().job;
}
const deletionConfirmation = job => ({ id: job.id, registrationId: 3, digest: job.digest, confirmationText: job.confirmationText, confirmed: true });
for (const mode of ['new', 'revoke_access', 'delete_guest']) test('Deletion HTTP: preview is non-executing and confirmation is atomic and idempotent; ' + mode, async () => {
  const db = deletionDatabase(mode);
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app, '/unlock', { password }));
    const job = await deletionPreview(app, cookie);
    assert.equal(job.requiresTakeover, mode !== 'new'); assert.match(job.digest, /^[a-f0-9]{64}$/);
    assert.match(db.state.data.plan.metadata_json.databaseDigest,/^[a-f0-9]{64}$/); assert.equal(Object.hasOwn(job,'databaseDigest'),false);
    assert.equal(executableWrites(db.state.calls).length, 0); assert.equal(db.state.data.revoked, false);
    const confirmation = deletionConfirmation(job), before = db.state.calls.length;
    const reply = await deletionRequest(app, cookie, 'confirm', confirmation);
    assert.equal(reply.statusCode, 202, reply.body); assert.equal(reply.json().job.confirmed, true);
    assert.equal(db.state.data.operation.type, 'delete_guest'); assert.equal(db.state.data.revoked, true);
    const writes = executableWrites(db.state.calls.slice(before));
    for (const table of ['registrations', 'email_otps', 'qr_pairing_sessions', 'sms_otp_challenges']) assert.ok(writes.some(sql => sql.startsWith('UPDATE public.' + table + ' ')), table);
    assert.equal(writes.some(sql => sql.startsWith('INSERT INTO public.guest_access_operations')), mode === 'new');
    assert.equal(db.state.calls.at(-2), 'COMMIT');
    const count = executableWrites(db.state.calls).length;
    assert.equal((await deletionRequest(app, cookie, 'confirm', confirmation)).statusCode, 200);
    assert.equal(executableWrites(db.state.calls).length, count);
  }, { pool: db });
});
for (const blocker of ['lock', 'claim', 'producer', 'stale', 'protected']) test('Deletion HTTP: preview rejects active work or stale router evidence; ' + blocker, async () => {
  const db = deletionDatabase('delete_guest');
  db.state.locked = blocker !== 'lock'; db.state.liveClaim = blocker === 'claim'; db.state.producer = blocker === 'producer'; db.state.stale = blocker === 'stale'; db.state.protected = blocker === 'protected';
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app, '/unlock', { password }));
    const reply = await deletionRequest(app, cookie, 'preview', { requestId: '11111111-1111-4111-8111-111111111111', registrationId: 3 });
    assert.equal(reply.statusCode, 409, reply.body); assert.equal(db.state.data.plan, null);
    assert.equal(executableWrites(db.state.calls).length, 0); assert.ok(db.state.calls.includes('ROLLBACK'));
  }, { pool: db });
});
for (const change of ['version', 'devices', 'fingerprint', 'expiry', 'digest', 'registration', 'unconfirmed', 'actor', 'database-failure']) test('Deletion HTTP: rejected or failed confirmation never commits a deletion intent; ' + change, async () => {
  const db = deletionDatabase();
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app, '/unlock', { password })), job = await deletionPreview(app, cookie);
    const body = deletionConfirmation(job);
    if (change === 'version') db.state.data.version = '2';
    if (change === 'devices') db.state.data.devices.push(26);
    if (change === 'fingerprint') db.state.data.guestVersion = 'guest-v2';
    if (change === 'expiry') db.state.data.plan.metadata_json.expiresAt = Date.now() - 1;
    if (change === 'digest') body.digest = '00'.repeat(32);
    if (change === 'registration') { body.registrationId = 4; body.confirmationText = 'DELETE REGISTRATION 4 PERMANENTLY'; }
    if (change === 'unconfirmed') body.confirmed = false;
    if (change === 'database-failure') db.state.failOn = 'UPDATE public.sms_otp_challenges';
    const before = db.state.calls.length;
    const reply = await deletionRequest(app, cookie, 'confirm', body, change === 'actor' ? { 'x-forwarded-user': 'bob' } : {});
    assert.equal(reply.statusCode, change === 'actor' ? 403 : change === 'unconfirmed' ? 400 : change === 'database-failure' ? 503 : 409, reply.body);
    assert.equal(db.state.data.operation, null); assert.equal(db.state.data.revoked, false);
    assert.equal(db.state.data.plan.action, 'guest_authoritative_deletion_preview');
    assert.equal(db.state.calls.slice(before).includes('COMMIT'), false);
    assert.equal(reply.body.includes('SIMULATED_DATABASE_FAILURE'), false);
  }, { pool: db });
});

for (const replay of [false,true]) test('Deletion child guard: batch membership blocks single confirmation without writes / replay=' + replay, async () => {
  const db = deletionDatabase();
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app,'/unlock',{ password })), job = await deletionPreview(app,cookie);
    db.state.batchOwned = true;
    if (replay) { db.state.data.plan.action = 'guest_authoritative_deletion_confirmed'; db.state.data.plan.metadata_json.executionState = 'execution_pending'; }
    const read = await app.inject({ method: 'GET', url: deletionEndpoint + '?id=' + job.id, remoteAddress: peer, headers: { 'x-forwarded-user': 'alice', cookie } });
    assert.equal(read.statusCode,200,read.body); assert.equal(read.json().job.canConfirm,false);
    const before = db.state.calls.length;
    for (let index = 0; index < 2; index++) { const rejected = await deletionRequest(app,cookie,'confirm',deletionConfirmation(job)); assert.equal(rejected.statusCode,409,rejected.body); }
    assert.equal(executableWrites(db.state.calls.slice(before)).length,0); assert.equal(db.state.calls.slice(before).includes('BEGIN'),false);
    assert.equal(db.state.data.revoked,false); assert.equal(db.state.data.operation,null);
  }, { pool: db });
});
test('Deletion HTTP: missing elevation and foreign-origin or wrong-action writes never reach the database', async () => {
  const db = deletionDatabase();
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app, '/unlock', { password }));
    for (const changes of [{ cookie: null }, { origin: 'https://foreign.test.invalid' }, { 'x-guest-admin-action': 'wrong-action' }]) {
      const before = db.state.calls.length;
      const reply = await deletionRequest(app, cookie, 'preview', { requestId: '11111111-1111-4111-8111-111111111111', registrationId: 3 }, changes);
      assert.equal(reply.statusCode, 403, reply.body); assert.equal(db.state.calls.length, before);
    }
  }, { pool: db });
});

test('Godmode HTTP: trusted identity, origin, media type and action checks precede verification', async () => {
  await withPortal(async (app, state) => {
    const cases = [
      [{ 'x-forwarded-user': null }, peer, 401], [{}, '203.0.113.7', 403],
      [{ 'x-forwarded-for': peer }, '203.0.113.7', 403], [{ origin: null }, peer, 403],
      [{ origin: 'https://foreign.test.invalid' }, peer, 403],
      [{ 'sec-fetch-site': 'cross-site' }, peer, 403],
      [{ 'x-guest-admin-action': null }, peer, 403],
      [{ 'x-guest-admin-action': 'revoke-access' }, peer, 403],
      [{ 'content-type': 'text/plain' }, peer, 415]
    ];
    for (const [changes, remoteAddress, code] of cases) {
      const reply = await post(app, '/unlock', { password }, changes, remoteAddress);
      assert.equal(reply.statusCode, code, reply.body);
      assert.equal(reply.headers['set-cookie'], undefined);
      assert.match(reply.headers['cache-control'], /no-store/);
    }
    assert.equal(state.calls, 0);
  });
});

test('Godmode HTTP: secure host cookie, actor binding, duplicate rejection and fixed expiry', async () => {
  await withPortal(async (app, state) => {
    const unlocked = await post(app, '/unlock', { password });
    const cookie = cookieFrom(unlocked);
    const token = cookie.slice(cookie.indexOf('=') + 1);
    const setCookie = unlocked.headers['set-cookie'];
    for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=600']) assert.ok(setCookie.includes(flag));
    assert.equal(/domain=/i.test(setCookie), false);
    assert.deepEqual(unlocked.json(), { status: 'unlocked', expiresAt: 1000000 + GODMODE_SESSION_TTL_MS });
    assert.equal(unlocked.body.includes(token), false);
    assert.equal(unlocked.body.includes(password), false);
    const active = await status(app, cookie);
    assert.deepEqual(active.json(), { enabled: true, active: true, expiresAt: unlocked.json().expiresAt });
    assert.match(active.headers['cache-control'], /no-store/);
    assert.equal((await status(app, cookie, 'bob')).json().active, false);
    assert.equal((await status(app, cookie + '; ' + cookie)).json().active, false);
    assert.equal((await status(app, GODMODE_COOKIE_NAME + '=%invalid')).json().active, false);
    state.advance(GODMODE_SESSION_TTL_MS);
    assert.deepEqual((await status(app, cookie)).json(), { enabled: true, active: false, expiresAt: null });
    const logs = state.lines.join('');
    assert.equal(logs.includes(password), false);
    assert.equal(logs.includes(token), false);
  });
});

test('Godmode HTTP: lock requires own cookie, same origin and explicit confirmation', async () => {
  await withPortal(async app => {
    const cookie = cookieFrom(await post(app, '/unlock', { password }));
    assert.equal((await post(app, '/lock', { confirmed: true }, { cookie, 'x-forwarded-user': 'bob' })).statusCode, 200);
    assert.equal((await status(app, cookie)).json().active, true);
    const foreign = await post(app, '/lock', { confirmed: true }, { cookie, origin: 'https://foreign.test.invalid' });
    assert.equal(foreign.statusCode, 403);
    assert.equal(foreign.headers['set-cookie'], undefined);
    const unconfirmed = await post(app, '/lock', { confirmed: false }, { cookie });
    assert.equal(unconfirmed.statusCode, 400);
    assert.equal(unconfirmed.headers['set-cookie'], undefined);
    assert.equal((await status(app, cookie)).json().active, true);
    const locked = await post(app, '/lock', { confirmed: true }, { cookie });
    assert.deepEqual(locked.json(), { status: 'locked' });
    assert.match(locked.headers['set-cookie'], /Max-Age=0/);
    assert.equal((await status(app, cookie)).json().active, false);
  });
});

test('Godmode HTTP: disabled, incorrect and failing verifiers never disclose input or issue cookies', async () => {
  const marker = 'PRIVATE_HTTP_VERIFIER_ERROR';
  for (const options of [{ enabled: false }, { verify: async () => false },
    { verify: async () => { throw new Error(marker); } }]) {
    await withPortal(async (app, state) => {
      const reply = await post(app, '/unlock', { password });
      assert.equal(reply.statusCode, 403);
      assert.equal(reply.headers['set-cookie'], undefined);
      assert.equal((await status(app)).json().active, false);
      const output = reply.body + state.lines.join('');
      assert.equal(output.includes(password), false);
      assert.equal(output.includes(marker), false);
      if (options.enabled === false) assert.equal(state.calls, 0);
    }, options);
  }
});

test('Godmode HTTP: actor attempt limit returns Retry-After without verifying a sixth password', async () => {
  await withPortal(async (app, state) => {
    for (let i = 0; i < 5; i++) assert.equal((await post(app, '/unlock', { password: 'wrong-test-password' })).statusCode, 403);
    const limited = await post(app, '/unlock', { password });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['retry-after'], '900');
    assert.equal(limited.headers['set-cookie'], undefined);
    assert.equal(state.calls, 5);
    state.advance(GODMODE_ATTEMPT_WINDOW_MS);
    cookieFrom(await post(app, '/unlock', { password }));
    assert.equal(state.calls, 6);
  });
});

test('Godmode HTTP: concurrent verification returns busy and completes the original request', { timeout: 5000 }, async () => {
  let started;
  let finish;
  const entered = new Promise(resolve => { started = resolve; });
  await withPortal(async (app, state) => {
    const pending = post(app, '/unlock', { password });
    await entered;
    try {
      const busy = await post(app, '/unlock', { password }, { 'x-forwarded-user': 'bob' });
      assert.equal(busy.statusCode, 409);
      assert.equal(busy.headers['retry-after'], '1');
      assert.equal(busy.headers['set-cookie'], undefined);
      assert.equal(state.calls, 1);
    } finally { finish(true); }
    cookieFrom(await pending);
  }, { verify: async () => { started(); return await new Promise(resolve => { finish = resolve; }); } });
});

test('Godmode HTTP: auth mode none cannot grant elevation through supplied identity headers', async () => {
  await withPortal(async (app, state) => {
    assert.equal((await status(app)).statusCode, 403);
    const reply = await post(app, '/unlock', { password });
    assert.equal(reply.statusCode, 403);
    assert.equal(reply.headers['set-cookie'], undefined);
    assert.equal(state.calls, 0);
  }, { authMode: 'none' });
});

test('Godmode HTTP: malformed bodies reject before verification and route rate limiting stays enabled', async () => {
  await withPortal(async (app, state) => {
    for (const body of [{}, null, [], { password: 42 }, { password: '' },
      { password: 'x'.repeat(1025) }, { password, extra: true }, { password: true }]) {
      const reply = await post(app, '/unlock', body);
      assert.equal(reply.statusCode, 400, reply.body);
      assert.equal(reply.headers['set-cookie'], undefined);
    }
    assert.equal(state.calls, 0);
  });
  await withPortal(async (app, state) => {
    for (let i = 0; i < 10; i++) assert.equal((await post(app, '/unlock', { password: 42 })).statusCode, 400);
    assert.equal((await post(app, '/unlock', { password: 42 })).statusCode, 429);
    assert.equal(state.calls, 0);
  });
});

test('Godmode HTTP: GET and HEAD never unlock or issue an elevation cookie', async () => {
  await withPortal(async (app, state) => {
    for (const method of ['GET', 'HEAD']) {
      const reply = await app.inject({ method, url: base + '/unlock', remoteAddress: peer,
        headers: { 'x-forwarded-user': 'alice' } });
      assert.equal(reply.statusCode, 404);
      assert.equal(reply.headers['set-cookie'], undefined);
      const current = await status(app, undefined, 'alice', method);
      assert.equal(current.statusCode, 200);
      assert.equal(current.headers['set-cookie'], undefined);
      if (method === 'HEAD') assert.equal(current.body, '');
    }
    assert.equal((await status(app)).json().active, false);
    assert.equal(state.calls, 0);
  });
});

test('Godmode HTTP: reauthentication rotates the cookie; a rejected password does not revoke an existing grant', async () => {
  await withPortal(async app => {
    const first = cookieFrom(await post(app, '/unlock', { password }));
    const rejected = await post(app, '/unlock', { password: 'wrong-test-password' }, { cookie: first });
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal((await status(app, first)).json().active, true);
    const second = cookieFrom(await post(app, '/unlock', { password }, { cookie: first }));
    assert.notEqual(first, second);
    assert.equal((await status(app, first)).json().active, false);
    assert.equal((await status(app, second)).json().active, true);
  });
});
