import test from 'node:test';
import assert from 'node:assert/strict';
import { readRouterExpiry, compareRouterExpiry } from '../dist/admin-prod-src-router-expiry-comparison.js';
const at = '2026-11-04T16:55:55.608Z';
const valid = readRouterExpiry('guest-activation:fixture | gp-expiry-v1=' + at);
test('Expiry comparison: seconds and milliseconds within the same UTC minute match without changing timestamps', () => {
  for (const value of ['2026-11-04T16:55:00.000Z', '2026-11-04T16:55:55.609Z', '2026-11-04T16:55:59.999Z']) {
    for (const db of [value, new Date(value)]) assert.deepEqual(compareRouterExpiry(db, valid), { state: 'matched', databaseEndsAt: value, routerEndsAt: at });
    assert.equal(compareRouterExpiry(at, readRouterExpiry('gp-expiry-v1=' + value)).state, 'matched');
  }
});
test('Expiry comparison: minute boundaries and different dates never match or round up', () => {
  const end = readRouterExpiry('gp-expiry-v1=2026-11-04T16:55:59.999Z');
  for (const value of ['2026-11-04T16:56:00.000Z', '2026-11-04T17:55:59.999Z', '2026-11-05T16:55:59.999Z']) {
    for (const db of [value, new Date(value)]) assert.equal(compareRouterExpiry(db, end).state, 'different');
  }
});
test('Expiry comparison: exact marker and Date/string database equality', () => {
  assert.deepEqual(valid, { state: 'valid', expiresAt: at });
  for (const db of [at, new Date(at)]) assert.deepEqual(compareRouterExpiry(db, valid), { state: 'matched', databaseEndsAt: at, routerEndsAt: at });
  assert.equal(compareRouterExpiry('2026-11-03T16:55:55.608Z', valid).state, 'different');
});
test('Expiry comparison: missing and malformed data never imply equality', () => {
  for (const comment of [undefined, '', 'guest-activation:fixture']) {
    const marker = readRouterExpiry(comment); assert.equal(marker.state, 'missing'); assert.equal(compareRouterExpiry(at, marker).state, 'marker_missing');
  }
  for (const db of [null, undefined]) assert.equal(compareRouterExpiry(db, valid).state, 'database_missing');
  for (const db of ['', 'invalid', new Date(NaN), '2026-02-30T00:00:00.000Z']) assert.equal(compareRouterExpiry(db, valid).state, 'database_invalid');
});
for (const comment of [null, 42, {}, 'x'.repeat(4097), 'gp-expiry-v1=invalid', 'gp-expiry-v1=2026-02-30T00:00:00.000Z', 'gp-expiry-v2=' + at, 'prefixgp-expiry-v1=' + at, 'gp-expiry-v1=' + at + 'suffix', 'gp-expiry-v1=' + at + ' | gp-expiry-v1=' + at, 'gp-expiry-v1=' + at + ' | gp-expiry-v2=unknown', 'gp-expiry-v1=' + at + '\n']) test('Expiry parser rejects malformed comment / ' + String(comment).slice(0, 90), () => {
  const marker = readRouterExpiry(comment); assert.deepEqual(marker, { state: 'invalid', expiresAt: null }); assert.equal(compareRouterExpiry(at, marker).state, 'marker_invalid');
});
test('Expiry comparison: past dates remain observable; no current-time fallback or raw comment disclosure', () => {
  const old = '2000-01-01T00:00:00.000Z'; const marker = readRouterExpiry('PRIVATE_COMMENT | gp-expiry-v1=' + old);
  assert.equal(compareRouterExpiry(old, marker).state, 'matched'); assert.equal(JSON.stringify(marker).includes('PRIVATE_COMMENT'), false);
});
