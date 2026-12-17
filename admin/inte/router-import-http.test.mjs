import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { registerRouterImportRoutes } from '../dist/admin-prod-src-router-import-routes.js';
import { getRequestActor } from '../dist/admin-prod-src-actor.js';
import { createGodmodeSessions } from '../dist/admin-prod-src-godmode-sessions.js';

const origin = 'https://admin.test.invalid', peer = '192.0.2.10', base = '/api/maintenance/router-import';
const key = '11111111-1111-4111-8111-111111111111';
const previewBody = { requestId: key, registrationId: 701 };
const confirmBody = { id: '41', digest: 'a'.repeat(64), confirmationText: 'Import fixture confirmation', confirmed: true };
async function withPortal(run, options = {}) {
  const env = { ADMIN_LOGIN_USER: 'test', ADMIN_LOGIN_PASSWORD: 'test-fixture-not-a-real-password', ADMIN_AUTH_MODE: options.authMode ?? 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user', ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24', ADMIN_PUBLIC_ORIGIN: origin };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  const app = Fastify({ logger: false, trustProxy: false });
  const sessions = createGodmodeSessions({ enabled: true, async verify(value) { return value === 'HTTP_FIXTURE_ONLY_PASSWORD'; } });
  const state = { calls: [], error: null, job: { id: '41', requestId: key, action: 'import_router', registrationId: 701, status: 'awaiting_confirmation', confirmed: false, canConfirm: true, digest: confirmBody.digest, confirmationText: confirmBody.confirmationText, targets: [{ username: 'guest-701-801-abcdef12', routerId: '*A1' }], deviceIds: [801] } };
  let serial = 0; const cookies = new Map();
  async function cookieFor(subject) {
    if (!subject || subject.startsWith('system:') || options.locked || options.authMode === 'none') return null;
    if (!cookies.has(subject)) {
      const actor = getRequestActor({ 'x-forwarded-user': subject });
      const result = await sessions.unlock(actor, 'HTTP_FIXTURE_ONLY_PASSWORD');
      assert.equal(result.status, 'unlocked'); cookies.set(subject, '__Host-guestportal-godmode=' + result.token);
    }
    return cookies.get(subject);
  }
  const store = Object.fromEntries(['get','preview','confirm'].map(method => [method, async (actor, input) => {
    state.calls.push({ method, actor, input: structuredClone(input) }); if (state.error) throw state.error;
    return structuredClone(state.job);
  }]));
  try {
    await app.register(rateLimit, { global: false, keyGenerator: request => getRequestActor(request.headers).subject ?? request.ip });
    registerRouterImportRoutes(app, { pool: { async connect() { throw new Error('UNEXPECTED_DATABASE_CONNECTION'); } }, store, executionEnabled: options.enabled !== false, authorize: request => {
      if (options.authorizeError) throw new Error('PRIVATE_AUTHORIZATION_ERROR');
      const cookie = request.headers.cookie;
      const parts = typeof cookie === 'string' ? cookie.split(';').map(part => part.trim()).filter(part => part.startsWith('__Host-guestportal-godmode=')) : [];
      if (parts.length !== 1) return false;
      const token = parts[0].slice('__Host-guestportal-godmode='.length);
      return sessions.inspect(getRequestActor(request.headers), token) !== null;
    } });
    store.diagnose = async (actor, id) => {
      state.calls.push({ method: 'diagnose', actor, input: id });
      if (state.error) throw state.error;
      return actor === 'alice' && id === '41' ? { id, registrationId: 701, status: 'needs_review', canRetry: false } : null;
    };
    store.closeRejected = async (actor, input) => {
      state.calls.push({ method: 'closeRejected', actor, input: structuredClone(input) });
      if (state.error) throw state.error;
      if (actor !== 'alice' || input.id !== '41') throw new Error('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
      return { ...state.job, status: 'cancelled', confirmed: true, canConfirm: false };
    };
    await app.ready();
    async function send(method, path, payload, changes = {}, remoteAddress = peer) {
      const headers = { 'x-forwarded-user': method === 'GET' || method === 'HEAD' ? 'alice' : 'fixture-' + ++serial, ...changes };
      for (const name of Object.keys(headers)) if (headers[name] === null) delete headers[name];
      const cookie = await cookieFor(headers['x-forwarded-user']);
      if (cookie && !Object.hasOwn(headers, 'cookie')) headers.cookie = cookie;
      return app.inject({ method, url: path, remoteAddress, headers, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
    }
    const get = (query = '', changes = {}, address = peer, method = 'GET') => send(method, base + query, undefined, changes, address);
    const post = (phase, payload, changes = {}, address = peer) => send('POST', base + '/' + phase, payload, { origin, 'content-type': 'application/json', 'x-guest-admin-action': phase + '-router-import', ...changes }, address);
    await run({ app, state, get, post, cookieFor });
  } finally {
    try { await app.close(); } finally { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
  }
}
function noStore(reply) { assert.match(String(reply.headers['cache-control']), /no-store/); }

test('Import recovery HTTP: closure binds exact consent to the authenticated actor even when import execution is disabled', async () => {
  await withPortal(async f => {
    const body = { id: '41', digest: confirmBody.digest, confirmed: true };
    const reply = await f.post('close-rejected', body, { 'x-forwarded-user': 'alice' });
    assert.equal(reply.statusCode, 200, reply.body); noStore(reply); assert.equal(reply.json().job.status, 'cancelled');
    assert.deepEqual(f.state.calls, [{ method: 'closeRejected', actor: 'alice', input: body }]);
  }, { enabled: false });
});

test('Import recovery HTTP: invalid or additional closure fields never reach the store', async () => {
  await withPortal(async f => {
    const body = { id: '41', digest: confirmBody.digest, confirmed: true };
    for (const value of [null, {}, { ...body, id: '0' }, { ...body, digest: 'bad' }, { ...body, confirmed: false }, { ...body, confirmed: 'true' }, { ...body, actor: 'other' }, { ...body, registrationId: 701 }]) assert.equal((await f.post('close-rejected', value)).statusCode, 400);
    assert.equal(f.state.calls.length, 0);
  });
});

for (const options of [{ locked: true }, { authMode: 'none' }, { authorizeError: true }]) test('Import recovery HTTP: missing elevation cannot close an approval / ' + JSON.stringify(options), async () => {
  await withPortal(async f => { assert.equal((await f.post('close-rejected', { id: '41', digest: confirmBody.digest, confirmed: true })).statusCode, 403); assert.equal(f.state.calls.length, 0); }, options);
});

test('Import recovery HTTP: exact origin, JSON media type and dedicated action header are mandatory', async () => {
  await withPortal(async f => {
    for (const [headers, expected] of [[{ origin: null },403], [{ origin: 'https://foreign.test.invalid' },403], [{ 'content-type': 'text/plain' },415], [{ 'x-guest-admin-action': 'confirm-router-import' },403], [{ 'sec-fetch-site': 'cross-site' },403]]) assert.equal((await f.post('close-rejected', { id: '41', digest: confirmBody.digest, confirmed: true }, headers)).statusCode, expected);
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import recovery HTTP: foreign and missing approvals remain indistinguishable', async () => {
  await withPortal(async f => {
    for (const [id, user] of [['42','alice'], ['41','bob']]) { const reply = await f.post('close-rejected', { id, digest: confirmBody.digest, confirmed: true }, { 'x-forwarded-user': user }); assert.equal(reply.statusCode, 404); assert.equal(reply.json().job, undefined); }
  });
});

test('Import recovery HTTP: changed inventory rejects and private dependency errors never claim closure', async () => {
  await withPortal(async f => { for (const [code, status] of [['ROUTER_IMPORT_PLAN_CHANGED',409], ['PRIVATE_CLOSURE_ERROR',503]]) { f.state.error = new Error(code); const reply = await f.post('close-rejected', { id: '41', digest: confirmBody.digest, confirmed: true }, { 'x-forwarded-user': 'alice' }); assert.equal(reply.statusCode, status); assert.equal(reply.json().job, undefined); assert.doesNotMatch(reply.body, /PRIVATE_/); } });
});

test('Import diagnosis HTTP: GET and HEAD bind the actor and never call preview or confirmation', async () => {
  await withPortal(async f => {
    const reply = await f.get('/diagnosis?id=41'); assert.equal(reply.statusCode, 200, reply.body); noStore(reply);
    assert.equal(reply.json().diagnosis.canRetry, false); assert.equal(reply.json().job, undefined);
    const head = await f.get('/diagnosis?id=41', {}, peer, 'HEAD'); assert.equal(head.statusCode, 200); assert.equal(head.body, '');
    assert.deepEqual(f.state.calls, [{ method: 'diagnose', actor: 'alice', input: '41' }, { method: 'diagnose', actor: 'alice', input: '41' }]);
  });
});

test('Import diagnosis HTTP: invalid, extra and duplicate selectors stop before the store', async () => {
  await withPortal(async f => {
    for (const query of ['', '?id=0', '?id=9223372036854775808', '?id=41&id=42', '?id=41&actor=other', '?requestId=' + key]) assert.equal((await f.get('/diagnosis' + query)).statusCode, 400);
    assert.equal(f.state.calls.length, 0);
  });
});

for (const options of [{ locked: true }, { authMode: 'none' }, { authorizeError: true }]) test('Import diagnosis HTTP: elevation is mandatory / ' + JSON.stringify(options), async () => {
  await withPortal(async f => { assert.equal((await f.get('/diagnosis?id=41')).statusCode, 403); assert.equal(f.state.calls.length, 0); }, options);
});

test('Import diagnosis HTTP: foreign identities and missing jobs disclose no diagnosis', async () => {
  await withPortal(async f => {
    const cookie = await f.cookieFor('alice');
    assert.equal((await f.get('/diagnosis?id=41', { 'x-forwarded-user': 'bob', cookie })).statusCode, 403);
    const missing = await f.get('/diagnosis?id=42'); assert.equal(missing.statusCode, 404); assert.equal(missing.json().diagnosis, undefined);
  });
});

test('Import diagnosis HTTP: dependency failures stay sanitized and disabled execution still permits diagnosis', async () => {
  await withPortal(async f => {
    assert.equal((await f.get('/diagnosis?id=41')).statusCode, 200);
    f.state.error = new Error('PRIVATE_DIAGNOSIS_FAILURE'); const reply = await f.get('/diagnosis?id=41');
    assert.equal(reply.statusCode, 503); assert.equal(reply.json().code, 'ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE'); assert.doesNotMatch(reply.body, /PRIVATE_/); noStore(reply);
  }, { enabled: false });
});

test('Import HTTP: GET and HEAD only read the authenticated actor’s status', async () => {
  await withPortal(async f => {
    const get = await f.get('?id=41'); assert.equal(get.statusCode, 200, get.body); noStore(get);
    const head = await f.get('?id=41', {}, peer, 'HEAD'); assert.equal(head.statusCode, 200); assert.equal(head.body, '');
    assert.deepEqual(f.state.calls, [{ method: 'get', actor: 'alice', input: { id: '41' } }, { method: 'get', actor: 'alice', input: { id: '41' } }]);
  });
});

test('Import HTTP: missing identity and spoofed proxy headers cannot reach the store', async () => {
  await withPortal(async f => {
    assert.equal((await f.get('', { 'x-forwarded-user': null })).statusCode, 401);
    assert.equal((await f.get('', {}, '203.0.113.10')).statusCode, 403);
    assert.equal((await f.get('', { 'x-forwarded-for': peer }, '203.0.113.10')).statusCode, 403);
    assert.equal(f.state.calls.length, 0);
  });
});

for (const options of [{ locked: true }, { authMode: 'none' }, { authorizeError: true }]) test('Import HTTP: absent or failed superadmin authorization denies all operations / ' + JSON.stringify(options), async () => {
  await withPortal(async f => {
    assert.equal((await f.get()).statusCode, 403);
    assert.equal((await f.post('preview', previewBody)).statusCode, 403);
    assert.equal((await f.post('confirm', confirmBody)).statusCode, 403); assert.equal(f.state.calls.length, 0);
  }, options);
});

test('Import HTTP: another actor cannot reuse a valid elevation cookie', async () => {
  await withPortal(async f => {
    const cookie = await f.cookieFor('alice');
    assert.equal((await f.get('', { 'x-forwarded-user': 'bob', cookie })).statusCode, 403);
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import HTTP: origin, fetch metadata, JSON media type and exact action are mandatory', async () => {
  await withPortal(async f => {
    for (const [headers, status] of [[{ origin: null },403], [{ origin: 'https://foreign.test.invalid' },403], [{ origin: [origin,origin] },403], [{ 'sec-fetch-site': 'cross-site' },403], [{ 'content-type': 'text/plain' },415], [{ 'x-guest-admin-action': null },403], [{ 'x-guest-admin-action': 'confirm-router-import' },403], [{ 'x-guest-admin-action': ['preview-router-import','preview-router-import'] },403]]) {
      const reply = await f.post('preview', previewBody, headers); assert.equal(reply.statusCode, status, reply.body); noStore(reply);
    }
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import HTTP: strict preview body rejects actor, targets and malformed IDs before store access', async () => {
  await withPortal(async f => {
    for (const payload of [null, [], {}, { ...previewBody, registrationId: '701' }, { ...previewBody, registrationId: 0 }, { ...previewBody, registrationId: 2147483648 }, { ...previewBody, requestId: 'invalid' }, { ...previewBody, actor: 'other' }, { ...previewBody, targets: [] }]) {
      const reply = await f.post('preview', payload); assert.equal(reply.statusCode, 400, reply.body);
    }
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import HTTP: confirmation requires exact fields and literal true', async () => {
  await withPortal(async f => {
    for (const payload of [{}, { ...confirmBody, confirmed: false }, { ...confirmBody, confirmed: 'true' }, { ...confirmBody, id: '0' }, { ...confirmBody, id: '9223372036854775808' }, { ...confirmBody, digest: 'invalid' }, { ...confirmBody, confirmationText: '' }, { ...confirmBody, actor: 'other' }, { ...confirmBody, registrationId: 701 }]) {
      const reply = await f.post('confirm', payload); assert.equal(reply.statusCode, 400, reply.body);
    }
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import HTTP: ambiguous or extra status selectors reject without store access', async () => {
  await withPortal(async f => {
    for (const query of ['?id=0', '?id=9223372036854775808', '?requestId=invalid', '?id=41&requestId=' + key, '?actor=other', '?id=41&id=42']) {
      const reply = await f.get(query); assert.equal(reply.statusCode, 400, reply.body);
    }
    assert.equal(f.state.calls.length, 0);
  });
});

test('Import HTTP: preview binds server-authenticated actor; queued confirmation is 202, never completed import', async () => {
  await withPortal(async f => {
    const headers = { 'x-forwarded-user': 'alice' };
    const preview = await f.post('preview', previewBody, headers); assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(f.state.calls[0], { method: 'preview', actor: 'alice', input: previewBody });
    f.state.job = { ...f.state.job, status: 'execution_pending', confirmed: true, canConfirm: false };
    const confirmed = await f.post('confirm', confirmBody, headers); assert.equal(confirmed.statusCode, 202, confirmed.body); noStore(confirmed);
    assert.equal(confirmed.json().job.status, 'execution_pending'); assert.equal(confirmed.json().job.databaseChanged, undefined);
    assert.deepEqual(f.state.calls[1], { method: 'confirm', actor: 'alice', input: confirmBody });
    f.state.job.status = 'succeeded';
    assert.equal((await f.post('confirm', confirmBody, headers)).statusCode, 200);
  });
});

test('Import HTTP: disabled execution blocks both writes while own status stays readable', async () => {
  await withPortal(async f => {
    assert.equal((await f.post('preview', previewBody)).statusCode, 503);
    assert.equal((await f.post('confirm', confirmBody)).statusCode, 503); assert.equal(f.state.calls.length, 0);
    const reply = await f.get(); assert.equal(reply.statusCode, 200); assert.equal(reply.json().executionEnabled, false); assert.deepEqual(reply.json().actions, []);
    assert.equal(f.state.calls.length, 1); assert.equal(f.state.calls[0].method, 'get');
  }, { enabled: false });
});

for (const [code, status] of [['ROUTER_IMPORT_PLAN_CHANGED',409], ['ROUTER_IMPORT_TARGET_EXISTS',409], ['ROUTER_IMPORT_PREVIEW_NOT_FOUND',404], ['ROUTER_IMPORT_CONFIRMATION_INVALID',400], ['MAINTENANCE_EVIDENCE_INVALID',409], ['PRIVATE_DEPENDENCY_FAILURE',503]]) test('Import HTTP: safe dependency result mapping / ' + code, async () => {
  await withPortal(async f => {
    f.state.error = new Error(code); const reply = await f.post('confirm', confirmBody);
    assert.equal(reply.statusCode, status, reply.body); noStore(reply);
    assert.equal(reply.body.includes('PRIVATE_'), false); assert.equal(reply.json().job, undefined);
  });
});

test('Import HTTP: message getters are not invoked when sanitizing dependency failures', async () => {
  await withPortal(async f => {
    let invoked = false; f.state.error = Object.defineProperty({}, 'message', { get() { invoked = true; throw new Error('PRIVATE_GETTER'); } });
    const reply = await f.get(); assert.equal(reply.statusCode, 503); assert.equal(invoked, false); assert.equal(reply.body.includes('PRIVATE_'), false);
  });
});

test('Import HTTP: write budget allows three requests and rejects the fourth before store access', async () => {
  await withPortal(async f => {
    const headers = { 'x-forwarded-user': 'alice' };
    for (let index = 0; index < 3; index++) assert.equal((await f.post('preview', previewBody, headers)).statusCode, 200);
    const denied = await f.post('preview', previewBody, headers); assert.equal(denied.statusCode, 429); assert.ok(Number(denied.headers['retry-after']) > 0);
    assert.equal(f.state.calls.length, 3);
  });
});

test('Import HTTP: oversized JSON bodies stop before store access', async () => {
  await withPortal(async f => {
    const reply = await f.post('preview', { ...previewBody, extra: 'x'.repeat(3000) });
    assert.equal(reply.statusCode, 413, reply.body); assert.equal(f.state.calls.length, 0); noStore(reply);
  });
});
