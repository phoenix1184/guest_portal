import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuestRevocationTransport } from '../dist/admin-prod-src-guest-revocation-mikrotik.js';

const config = { baseUrl: 'https://router.invalid/rest/', username: 'mock-admin', password: 'mock-secret' };
const target = { id: '*1', username: 'guest-7-2-abcdef12' };
function fixture(replies, changes = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, ...init, body: JSON.parse(init.body) });
    assert.ok(replies.length, 'Unexpected router request');
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { calls, transport: createGuestRevocationTransport({ ...config, ...changes }, { fetcher, allowTestTransport: true }) };
}

test('adapter reads users, sessions and cookies with exact REST requests', async () => {
  const f = fixture([[{ '.id': '*1', name: target.username }], [{ '.id': '*2', user: target.username }], [{ '.id': '*3', user: target.username }]]);
  assert.deepEqual(await f.transport.snapshot(), { users: [target], sessions: [{ id: '*2', username: target.username }], cookies: [{ id: '*3', username: target.username }] });
  assert.deepEqual(f.calls.map(({ url }) => url), ['https://router.invalid/rest/ip/hotspot/user/print', 'https://router.invalid/rest/ip/hotspot/active/print', 'https://router.invalid/rest/ip/hotspot/cookie/print']);
  assert.deepEqual(f.calls.map(({ body }) => body), [{ '.proplist': ['.id', 'name'] }, { '.proplist': ['.id', 'user'] }, { '.proplist': ['.id', 'user'] }]);
  for (const call of f.calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.headers.Authorization, `Basic ${Buffer.from('mock-admin:mock-secret').toString('base64')}`);
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('adapter freshly verifies identity before removing each resource', async () => {
  for (const [kind, resource, field] of [['users', 'user', 'name'], ['sessions', 'active', 'user'], ['cookies', 'cookie', 'user']]) {
    const f = fixture([[{ '.id': target.id, [field]: target.username }], {}]);
    await f.transport.remove(kind, target);
    assert.deepEqual(f.calls.map(({ url }) => url), [`https://router.invalid/rest/ip/hotspot/${resource}/print`, `https://router.invalid/rest/ip/hotspot/${resource}/remove`]);
    assert.deepEqual(f.calls[1].body, { '.id': target.id });
  }
});

test('adapter rejects identity changes without issuing removal', async () => {
  const f = fixture([[{ '.id': target.id, name: 'other' }]]);
  await assert.rejects(f.transport.remove('users', target), /identity changed/);
  assert.equal(f.calls.length, 1);
});

test('adapter treats an already absent entry as an idempotent removal', async () => {
  const f = fixture([[]]);
  await f.transport.remove('users', target);
  assert.equal(f.calls.length, 1);
});

test('adapter rejects protected and malformed targets before any request', async () => {
  for (const [kind, entry] of [['users', { ...target, id: '*0' }], ['users', { ...target, id: '../other' }], ['users', { ...target, username: ' ' }], ['unknown', target]]) {
    const f = fixture([]);
    await assert.rejects(f.transport.remove(kind, entry), /Invalid or protected/);
    assert.equal(f.calls.length, 0);
  }
});

test('adapter rejects invalid JSON, malformed lists and duplicate identities', async () => {
  const invalid = [new Response('not-json'), {}, [null], [{ '.id': '*1' }], [{ '.id': 'bad', name: target.username }], [{ '.id': '*1', name: ' ' }], [{ '.id': '*1', name: target.username }, { '.id': '*1', name: 'other' }]];
  for (const reply of invalid) {
    const f = fixture([reply]);
    await assert.rejects(f.transport.snapshot(), /Invalid MikroTik/);
    assert.equal(f.calls.length, 1);
  }
});

test('adapter reports HTTP and transport failures without leaking response details', async () => {
  for (const [reply, expected] of [[new Response('mock-secret', { status: 403 }), /HTTP 403/], [new Error('mock-secret'), /failed or timed out/]]) {
    const f = fixture([reply]);
    await assert.rejects(f.transport.snapshot(), (error) => {
      assert.match(error.message, expected);
      assert.ok(!error.message.includes('mock-secret'));
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
  const f = fixture([[{ '.id': target.id, name: target.username }], new Response('denied', { status: 500 })]);
  await assert.rejects(f.transport.remove('users', target), /HTTP 500/);
});

test('adapter rejects insecure URLs, missing credentials and invalid timeouts', () => {
  for (const change of [{ baseUrl: 'http://router.invalid/rest' }, { baseUrl: 'https://user:password@router.invalid/rest' }, { baseUrl: 'https://router.invalid/rest?x=1' }, { baseUrl: 'https://router.invalid/rest#x' }, { username: '' }, { password: ' ' }, { timeoutMs: 0 }, { timeoutMs: 60001 }, { timeoutMs: 1.5 }]) {
    assert.throws(() => createGuestRevocationTransport({ ...config, ...change }), /Invalid/);
  }
});

test('adapter blocks unapproved transport in test mode and allows explicit mocks', async () => {
  const previous = process.env.APP_ENV;
  process.env.APP_ENV = 'test';
  try {
    let calls = 0;
    const fetcher = async () => { calls++; return Response.json([]); };
    for (const options of [{}, { allowTestTransport: true }, { fetcher }, { fetcher: fetch, allowTestTransport: true }]) {
      const transport = createGuestRevocationTransport(config, options);
      await assert.rejects(transport.snapshot(), /blocked in APP_ENV=test/);
    }
    assert.equal(calls, 0);
    const f = fixture([[], [], []]);
    assert.deepEqual(await f.transport.snapshot(), { users: [], sessions: [], cookies: [] });
    assert.equal(f.calls.length, 3);
  } finally {
    if (previous === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = previous;
  }
});

test('adapter reads with explicitly selected HTTP or HTTPS without protocol fallback', async () => {
  for (const [ssl, scheme] of [[false, 'http'], [true, 'https']]) {
    const f = fixture([[], [], []], { ssl, baseUrl: scheme + '://router.invalid/rest/' });
    assert.deepEqual(await f.transport.snapshot(), { users: [], sessions: [], cookies: [] });
    assert.deepEqual(f.calls.map(call => call.url), ['user', 'active', 'cookie'].map(resource => scheme + '://router.invalid/rest/ip/hotspot/' + resource + '/print'));
    assert.ok(f.calls.every(call => call.method === 'POST' && call.redirect === 'error'));
  }
});

test('adapter HTTP removal keeps fresh identity checks and never removes a changed target', async () => {
  const http = { ssl: false, baseUrl: 'http://router.invalid/rest' };
  const f = fixture([[{ '.id': target.id, name: target.username }], {}], http);
  await f.transport.remove('users', target);
  assert.deepEqual(f.calls.map(call => call.url), [
    'http://router.invalid/rest/ip/hotspot/user/print',
    'http://router.invalid/rest/ip/hotspot/user/remove']);
  const changed = fixture([[{ '.id': target.id, name: 'other-user' }]], http);
  await assert.rejects(changed.transport.remove('users', target), /identity changed/);
  assert.equal(changed.calls.length, 1);
});

test('adapter rejects contradictory schemes and nonboolean SSL settings before transport use', () => {
  for (const changes of [
    { ssl: false, baseUrl: 'https://router.invalid/rest' },
    { ssl: true, baseUrl: 'http://router.invalid/rest' },
    { ssl: 'false', baseUrl: 'http://router.invalid/rest' },
    { ssl: 'true' },
    { ssl: 0 },
    { ssl: 1 },
    { ssl: true, baseUrl: 'ftp://router.invalid/rest' },
    { ssl: false, baseUrl: 'file:///rest' }
  ]) {
    assert.throws(() => createGuestRevocationTransport({ ...config, ...changes }), /Invalid/);
  }
});
