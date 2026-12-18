import assert from 'node:assert/strict';
import test from 'node:test';
import { createGodmodeSessions, GODMODE_SESSION_TTL_MS, GODMODE_ATTEMPT_WINDOW_MS } from '../dist/admin-prod-src-godmode-sessions.js';

const password = 'unit-test-session-password';
const actor = (name = 'alice') => ({ subject: name, username: name, email: null, source: 'trusted-proxy' });
const credentials = () => ({ enabled: true, async verify(value) { return value === password; } });
function grant(result) {
  assert.equal(result.status, 'unlocked');
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
  return result;
}

test('Godmode sessions: disabled credentials never invoke verification or grant elevation', async () => {
  let calls = 0;
  const sessions = createGodmodeSessions({ enabled: false, async verify() { calls++; return true; } });
  assert.deepEqual(await sessions.unlock(actor(), password), { status: 'disabled' });
  assert.equal(sessions.inspect(actor(), '_'.repeat(43)), null);
  assert.equal(sessions.revoke(actor(), '_'.repeat(43)), false);
  assert.equal(calls, 0);
});

test('Godmode sessions: invalid and anonymous identities stop before credential verification', async () => {
  let calls = 0;
  const sessions = createGodmodeSessions({ enabled: true, async verify() { calls++; return true; } });
  for (const invalid of [null, {}, actor(null), actor(''), actor(' alice '), actor('x'.repeat(257)),
    actor('alice\nroot'), actor('alice,bob'), { ...actor(), source: null },
    { ...actor(), source: 'direct' }, { ...actor(), username: 'bob' }]) {
    assert.deepEqual(await sessions.unlock(invalid, password), { status: 'rejected' });
  }
  assert.equal(calls, 0);
});

test('Godmode sessions: grant is bound to the authenticated actor and exposes only copied expiry metadata', async () => {
  const sessions = createGodmodeSessions(credentials(), () => 10000);
  const current = grant(await sessions.unlock(actor(), password));
  assert.equal(current.expiresAt, 10000 + GODMODE_SESSION_TTL_MS);
  assert.equal(sessions.inspect(actor('bob'), current.token), null);
  assert.equal(sessions.inspect({ ...actor(), source: null }, current.token), null);
  const metadata = sessions.inspect(actor(), current.token);
  assert.deepEqual(metadata, { expiresAt: current.expiresAt });
  metadata.expiresAt = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(sessions.inspect(actor(), current.token), { expiresAt: current.expiresAt });
  assert.equal(JSON.stringify(sessions).includes(current.token), false);
});

test('Godmode sessions: inspection never extends the fixed lifetime and exact expiry rejects', async () => {
  let time = 10000;
  const sessions = createGodmodeSessions(credentials(), () => time);
  const current = grant(await sessions.unlock(actor(), password));
  time = current.expiresAt - 1;
  assert.deepEqual(sessions.inspect(actor(), current.token), { expiresAt: current.expiresAt });
  time = current.expiresAt;
  assert.equal(sessions.inspect(actor(), current.token), null);
  assert.equal(sessions.revoke(actor(), current.token), false);
});

test('Godmode sessions: only the owning actor can revoke a current grant', async () => {
  const sessions = createGodmodeSessions(credentials());
  const current = grant(await sessions.unlock(actor(), password));
  assert.equal(sessions.revoke(actor('bob'), current.token), false);
  assert.ok(sessions.inspect(actor(), current.token));
  assert.equal(sessions.revoke(actor(), current.token), true);
  assert.equal(sessions.inspect(actor(), current.token), null);
  assert.equal(sessions.revoke(actor(), current.token), false);
});

test('Godmode sessions: successful reauthentication rotates only the owning actors token', async () => {
  const sessions = createGodmodeSessions(credentials());
  const first = grant(await sessions.unlock(actor(), password));
  const other = grant(await sessions.unlock(actor('bob'), password));
  assert.deepEqual(await sessions.unlock(actor(), 'wrong-test-password'), { status: 'rejected' });
  assert.ok(sessions.inspect(actor(), first.token));
  const second = grant(await sessions.unlock(actor(), password));
  assert.notEqual(first.token, second.token);
  assert.equal(sessions.inspect(actor(), first.token), null);
  assert.ok(sessions.inspect(actor(), second.token));
  assert.ok(sessions.inspect(actor('bob'), other.token));
});

test('Godmode sessions: five failed actor attempts block further verification until the actor window ends', async () => {
  let time = 10000;
  let calls = 0;
  const sessions = createGodmodeSessions({ enabled: true, async verify(value) { calls++; return value === password; } }, () => time);
  for (let i = 0; i < 5; i++) assert.deepEqual(await sessions.unlock(actor(), 'wrong-test-password'), { status: 'rejected' });
  assert.deepEqual(await sessions.unlock(actor(), password), { status: 'rate_limited', retryAfter: 900 });
  assert.equal(calls, 5);
  grant(await sessions.unlock(actor('bob'), password));
  time += GODMODE_ATTEMPT_WINDOW_MS;
  grant(await sessions.unlock(actor(), password));
  assert.equal(calls, 7);
});

test('Godmode sessions: the global verification budget cannot be bypassed by changing actors', async () => {
  let time = 10000;
  let calls = 0;
  const sessions = createGodmodeSessions({ enabled: true, async verify() { calls++; return false; } }, () => time);
  for (let i = 0; i < 20; i++) assert.deepEqual(await sessions.unlock(actor('user-' + i), password), { status: 'rejected' });
  assert.deepEqual(await sessions.unlock(actor('next-user'), password), { status: 'rate_limited', retryAfter: 60 });
  assert.equal(calls, 20);
  time += 60000;
  assert.deepEqual(await sessions.unlock(actor('after-window'), password), { status: 'rejected' });
  assert.equal(calls, 21);
});

test('Godmode sessions: concurrent credential verification is bounded and the busy state releases', async () => {
  let finish;
  let calls = 0;
  const sessions = createGodmodeSessions({ enabled: true, async verify() {
    calls++;
    if (calls === 1) return await new Promise(resolve => { finish = resolve; });
    return true;
  } });
  const first = sessions.unlock(actor(), password);
  assert.equal(calls, 1);
  assert.deepEqual(await sessions.unlock(actor('bob'), password), { status: 'busy' });
  assert.equal(calls, 1);
  finish(true);
  grant(await first);
  grant(await sessions.unlock(actor('bob'), password));
  assert.equal(calls, 2);
});

test('Godmode sessions: verifier errors reject without disclosure and do not leave verification busy', async () => {
  let calls = 0;
  const marker = 'PRIVATE_VERIFIER_ERROR';
  const sessions = createGodmodeSessions({ enabled: true, async verify() {
    calls++;
    if (calls === 1) throw new Error(marker);
    return true;
  } });
  const rejected = await sessions.unlock(actor(), password);
  assert.deepEqual(rejected, { status: 'rejected' });
  assert.equal(JSON.stringify(rejected).includes(marker), false);
  grant(await sessions.unlock(actor(), password));
  assert.equal(calls, 2);
});

test('Godmode sessions: malformed tokens reject and new service instances cannot reuse old grants', async () => {
  const sessions = createGodmodeSessions(credentials());
  const current = grant(await sessions.unlock(actor(), password));
  for (const token of [null, undefined, 42, {}, [], '', 'a'.repeat(42), 'a'.repeat(44), '$'.repeat(43), '_'.repeat(43)]) {
    assert.equal(sessions.inspect(actor(), token), null);
    assert.equal(sessions.revoke(actor(), token), false);
  }
  assert.ok(sessions.inspect(actor(), current.token));
  const restarted = createGodmodeSessions(credentials());
  assert.equal(restarted.inspect(actor(), current.token), null);
});

test('Godmode sessions: revokeSubject ends every elevated session of that user only', async () => {
  const sessions = createGodmodeSessions(credentials());
  const alice = grant(await sessions.unlock(actor('alice'), password));
  const bob = grant(await sessions.unlock(actor('bob'), password));
  assert.equal(sessions.revokeSubject('alice'), 1);
  assert.equal(sessions.inspect(actor('alice'), alice.token), null);
  assert.notEqual(sessions.inspect(actor('bob'), bob.token), null);
  assert.equal(sessions.revokeSubject('nobody'), 0);
});
