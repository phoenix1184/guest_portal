import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRouterReferenceInventory, ROUTER_REFERENCE_INVENTORY_SQL } from '../dist/admin-prod-src-router-reference-inventory.js';
import { serializeAdminError } from '../dist/admin-prod-src-logging.js';

test('Endtime inventory: canonical strings, Dates and missing values; malformed dates reject', async () => {
  const at = '2026-11-04T16:55:55.608Z';
  for (const value of [at, new Date(at), null, undefined]) {
    const result = await load([row({ database_ends_at: value })]);
    assert.equal(result.observations[0].guest.databaseEndsAt, value == null ? null : at);
  }
  for (const value of ['', 'invalid', '2026-02-30T00:00:00.000Z', '2026-11-04T16:55:55Z', new Date(NaN), 42, {}, []]) await assert.rejects(() => load([row({ database_ends_at: value })]), invalid);
});
test('Endtime inventory: SQL retains exact ownership, singleton evidence and earlier access deadline', () => {
  const sql = ROUTER_REFERENCE_INVENTORY_SQL;
  assert.match(sql, /count\(\*\)=1 AND count\(h\.ends_at\)=1/);
  assert.match(sql, /h\.registration_id=i\.registration_id AND h\.device_id=i\.device_id/);
  assert.match(sql, /h\.mikrotik_username=i\.mikrotik_username/);
  assert.match(sql, /h\.mikrotik_user_id IS NOT DISTINCT FROM i\.mikrotik_user_id/);
  assert.match(sql, /min\(LEAST\(h\.ends_at,COALESCE\(r\.expires_at,h\.ends_at\)\)\)/);
  assert.doesNotMatch(sql, /r\.verified_at\s*\+\s*make_interval/);
  assert.doesNotMatch(sql, /hours\s*=>\s*r\.access_duration_hours/);
  assert.doesNotMatch(sql, /r\.registration_method\s*=/);
});

const sources = ['hotspot_login', 'activation', 'revocation', 'reactivation'];
const row = (changes = {}) => ({ registration_id: 2, device_id: 24,
  mikrotik_username: 'guest-2-24-abcdef12', mikrotik_user_id: '*10',
  expected_presence: 'present', source_kind: 'hotspot_login', operation_status: null,
  reference_valid: true, ...changes });
const load = rows => loadRouterReferenceInventory({ async query() { return { rows }; } });
const invalid = error => error.message === 'ROUTER_REFERENCE_INVENTORY_INVALID';

test('Router inventory: fixed SQL is read-only and covers every reference source with an overflow sentinel', () => {
  const sql = ROUTER_REFERENCE_INVENTORY_SQL;
  for (const table of ['public.hotspot_logins', 'public.guest_activation_operations',
    'public.guest_access_operation_targets', 'public.guest_access_reactivation_targets']) assert.ok(sql.includes(table));
  assert.equal((sql.match(/\bUNION ALL\b/g) ?? []).length, 3);
  assert.equal((sql.match(/LEFT JOIN public\.registration_devices d/g) ?? []).length, 5);
  assert.match(sql, /LIMIT 10001\s*$/);
  assert.equal(/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CALL|DO)\b/i.test(sql), false);
  assert.equal(/\bSELECT\s+\*/i.test(sql), false);
  assert.equal(/\b(?:password|password_ciphertext|password_iv|password_tag|otp|otp_hash|token_hash|verify_token_hash|secret)\b/i.test(sql), false);
  assert.match(sql, /r\.full_name,qr\.host_guest_name,r\.email,r\.phone/);
  assert.match(sql, /d\.client_mac,d\.last_ip/);
  assert.match(sql, /LEFT JOIN LATERAL/);
  assert.match(sql, /token\.consumed_registration_id=i\.registration_id/);
});

test('Router inventory: exactly one fixed query maps all four sources to explicit DTOs', async () => {
  const calls = [];
  const rows = sources.map(source_kind => row({ source_kind,
    expected_presence: source_kind === 'revocation' ? 'absent' : 'present' }));
  const result = await loadRouterReferenceInventory({ async query(...args) { calls.push(args); return { rows }; } });
  assert.deepEqual(calls, [[ROUTER_REFERENCE_INVENTORY_SQL]]);
  assert.equal(result.references.length, 4);
  assert.equal(result.observations.length, 4);
  for (let i = 0; i < rows.length; i++) {
    assert.deepEqual(result.references[i], { registrationId: 2, deviceId: 24,
      username: rows[i].mikrotik_username, userId: '*10', expectedPresence: rows[i].expected_presence });
    assert.equal(result.observations[i].source, sources[i]);
    assert.equal(result.observations[i].operationStatus, null);
    assert.equal(result.observations[i].inProgress, false);
    assert.equal(result.observations[i].requiresReview, false);
  }
});

test('Router inventory: progress and manual-review states remain distinct', async () => {
  const progress = ['prepared', 'pending', 'running', 'retry_pending', 'cleanup_pending'];
  for (const operation_status of [...progress, 'succeeded', 'cancelled', 'needs_review', null]) {
    const result = await load([row({ source_kind: 'activation', operation_status })]);
    const observed = result.observations[0];
    assert.equal(observed.inProgress, progress.includes(operation_status));
    assert.equal(observed.requiresReview, operation_status === 'needs_review');
    assert.equal(observed.operationStatus, operation_status);
  }
});

test('Router inventory: a successful empty result stays empty without opening or releasing connections', async () => {
  let calls = 0;
  const forbidden = () => { throw new Error('UNEXPECTED_RESOURCE_ACCESS'); };
  const result = await loadRouterReferenceInventory({ async query() { calls++; return { rows: [] }; },
    connect: forbidden, release: forbidden, end: forbidden });
  assert.equal(calls, 1);
  assert.deepEqual(result, { references: [], observations: [] });
});

test('Router inventory: query failures remain unavailable and sanitized while retaining their diagnostic cause', async () => {
  const marker = 'PRIVATE_INVENTORY_DATABASE_ERROR';
  const failure = Object.assign(new Error(marker), { code: '57P01', query: marker, detail: marker });
  await assert.rejects(() => loadRouterReferenceInventory({ async query() { throw failure; } }), error => {
    assert.equal(error.message, 'ROUTER_REFERENCE_INVENTORY_UNAVAILABLE');
    assert.equal(error.cause, failure);
    const serialized = serializeAdminError(error);
    assert.equal(serialized.errorCode, '57P01');
    assert.equal(JSON.stringify(serialized).includes(marker), false);
    return true;
  });
});

test('Router inventory: malformed query results never become an empty successful inventory', async () => {
  for (const result of [null, undefined, {}, { rows: null }, { rows: {} }]) {
    await assert.rejects(() => loadRouterReferenceInventory({ async query() { return result; } }), invalid);
  }
});

test('Router inventory: invalid IDs, field types, expectations and metadata reject the entire result', async () => {
  const rows = [null, {}, row({ reference_valid: false }), row({ reference_valid: 'true' }),
    row({ registration_id: 0 }), row({ registration_id: '2' }), row({ registration_id: 2147483648 }),
    row({ device_id: -1 }), row({ device_id: 1.5 }), row({ mikrotik_username: '' }),
    row({ mikrotik_username: 'bad\nname' }), row({ mikrotik_username: 'x'.repeat(161) }),
    row({ mikrotik_user_id: 'invalid' }), row({ mikrotik_user_id: undefined }),
    row({ expected_presence: null }), row({ expected_presence: 'ignored' }),
    row({ source_kind: 'unknown_source' }), row({ operation_status: undefined }),
    row({ operation_status: '' }), row({ operation_status: 'PRIVATE_STATUS' }),
    row({ operation_status: 'x'.repeat(65) })];
  for (const value of rows) await assert.rejects(() => load([row(), value]), invalid);
});

test('Router inventory: exact row bound is accepted while overflow is never truncated', async () => {
  const result = await load(Array(10000).fill(row()));
  assert.equal(result.references.length, 10000);
  assert.equal(result.observations.length, 10000);
  await assert.rejects(() => load(Array(10001).fill(row())), invalid);
});

test('Router inventory: projection excludes private extras and returns detached reference copies', async () => {
  const marker = 'PRIVATE_INVENTORY_FIELD';
  const original = Object.freeze(row({ password: marker, email: marker, phone: marker,
    source_kind: 'revocation', operation_status: 'needs_review', expected_presence: 'absent' }));
  const permitted = Object.freeze({ ...original, full_name: 'Fixture Guest', host_guest_name: 'Fixture Host',
    email: 'guest@example.test', phone: '+41000000000', client_mac: '02:00:00:00:00:01',
    last_ip: '192.0.2.10', registration_status: 'verified', device_status: 'active', arbitrary_private_extra: marker });
  const result = await load(Object.freeze([permitted]));
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.deepEqual(result.observations[0].guest, { fullName: 'Fixture Guest', hostGuestName: 'Fixture Host',
    email: 'guest@example.test', phone: '+41000000000', clientMac: '02:00:00:00:00:01',
    lastIp: '192.0.2.10', registrationStatus: 'verified', deviceStatus: 'active' });
  assert.equal(Object.hasOwn(result.references[0], 'guest'), false);
  assert.equal(Object.hasOwn(result.references[0], 'email'), false);
  assert.notEqual(result.references[0], result.observations[0].reference);
  result.references[0].userId = '*FF';
  assert.equal(result.observations[0].reference.userId, '*10');
  result.observations[0].reference.username = 'changed';
  assert.equal(original.mikrotik_username, 'guest-2-24-abcdef12');
  assert.equal(original.mikrotik_user_id, '*10');
  assert.equal(result.observations[0].requiresReview, true);
});

test('Router inventory: guest fields enforce their explicit bounds and reject malformed metadata', async () => {
  const limits = { full_name: 500, host_guest_name: 80, email: 320, phone: 64,
    client_mac: 32, last_ip: 64, registration_status: 64, device_status: 64 };
  for (const [field, limit] of Object.entries(limits)) {
    for (const value of [1, {}, [], 'bad\nfield', 'x'.repeat(limit + 1)]) {
      await assert.rejects(() => load([row({ [field]: value })]), invalid, field);
    }
    const result = await load([row({ [field]: ' '.repeat(limit) })]);
    assert.ok(Object.values(result.observations[0].guest).every(value => value === null));
  }
});

test('Router inventory: ownership failures reject every source and no implicit database client exists', async () => {
  for (const source_kind of sources) {
    await assert.rejects(() => load([row({ source_kind, reference_valid: false })]), invalid);
  }
  await assert.rejects(() => loadRouterReferenceInventory(),
    error => error.message === 'ROUTER_REFERENCE_INVENTORY_UNAVAILABLE');
});
