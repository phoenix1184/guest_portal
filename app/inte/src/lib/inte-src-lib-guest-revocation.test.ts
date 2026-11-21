import assert from 'node:assert/strict';
import test from 'node:test';
import { revokeGuestRouterAccess, type GuestRevocationTransport, type RouterSnapshot } from '../../../prod/src/lib/prod-src-lib-guest-revocation.js';

// The only router revocation in use (app workers). Moved here from the admin tests, which
// covered an unused, weaker copy in the admin.
const reference = { username: 'guest-7-2-abcdef12', userId: '*1' };
function fixture() {
  const state: RouterSnapshot = {
    users: [{ id: '*0', username: 'default' }, { id: '*1', username: reference.username }, { id: '*2', username: 'other' }],
    sessions: [{ id: '*3', username: reference.username }, { id: '*4', username: 'other' }],
    cookies: [{ id: '*5', username: reference.username }, { id: '*6', username: 'other' }]
  };
  const calls: string[] = [];
  const transport: GuestRevocationTransport = {
    snapshot: async () => structuredClone(state),
    remove: async (kind, entry) => { calls.push(kind); state[kind] = state[kind].filter(item => item.id !== entry.id); }
  };
  return { state, calls, transport };
}

test('guest revocation: removes only the selected guest, accounts before dynamic state', async () => {
  const f = fixture();
  await revokeGuestRouterAccess(7, [reference], f.transport);
  assert.deepEqual(f.calls, ['users', 'sessions', 'cookies']);
  assert.deepEqual(f.state.users.map(entry => entry.id), ['*0', '*2']);
  assert.equal(f.state.sessions[0]!.username, 'other');
  assert.equal(f.state.cookies[0]!.username, 'other');
  await revokeGuestRouterAccess(7, [reference], f.transport); // repeat is a verified no-op
  assert.deepEqual(f.calls, ['users', 'sessions', 'cookies']);
});

test('guest revocation: rejects another registration and a protected router ID before deletion', async () => {
  for (const candidate of [{ ...reference, userId: '*0' }, { ...reference, username: 'guest-8-2-abcdef12' }]) {
    const f = fixture();
    await assert.rejects(revokeGuestRouterAccess(7, [candidate], f.transport), /INVALID_REFERENCE/);
    assert.equal(f.calls.length, 0);
  }
});

test('guest revocation: rejects a mismatched stored identity before any mutation', async () => {
  const f = fixture();
  await assert.rejects(revokeGuestRouterAccess(7, [{ ...reference, userId: '*2' }], f.transport), /ROUTER_IDENTITY_MISMATCH/);
  assert.equal(f.calls.length, 0);
});

test('guest revocation: never reports success if a router removal fails', async () => {
  const f = fixture();
  f.transport.remove = async () => { throw new Error('offline'); };
  await assert.rejects(revokeGuestRouterAccess(7, [reference], f.transport), /ROUTER_REMOVAL_INCOMPLETE/);
});

test('guest revocation: accepts a disappearance verified after a removal error', async () => {
  const f = fixture();
  const remove = f.transport.remove;
  f.transport.remove = async (kind, entry) => { await remove(kind, entry); throw new Error('response lost'); };
  await revokeGuestRouterAccess(7, [reference], f.transport);
  assert.equal(f.state.users.some(entry => entry.username === reference.username), false);
});

test('guest revocation: rejects an unverified final state', async () => {
  const f = fixture();
  f.transport.remove = async () => {};
  await assert.rejects(revokeGuestRouterAccess(7, [reference], f.transport), /ROUTER_STATE_REMAINS/);
});

test('guest revocation: stops at unknown accounts of the same guest and invalid router IDs', async () => {
  const unknown = fixture();
  unknown.state.users.push({ id: '*9', username: 'guest-7-3-abcdef12' });
  await assert.rejects(revokeGuestRouterAccess(7, [reference], unknown.transport), /UNKNOWN_ROUTER_REFERENCE/);
  assert.equal(unknown.calls.length, 0);
  const invalid = fixture();
  invalid.state.sessions.push({ id: 'not-a-router-id', username: 'other' });
  await assert.rejects(revokeGuestRouterAccess(7, [reference], invalid.transport), /INVALID_ROUTER_STATE/);
  assert.equal(invalid.calls.length, 0);
  await assert.rejects(revokeGuestRouterAccess(7, [{ ...reference, userId: 'id-1' }], fixture().transport), /INVALID_REFERENCE/);
});
