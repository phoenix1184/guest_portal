import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameOriginAdminAction } from '../dist/admin-prod-src-same-origin-action.js';

const origin = 'https://admin.test.invalid';
const ok = { origin, 'x-guest-admin-action': 'do-it' };
const check = (headers, expected = origin, action = 'do-it') => isSameOriginAdminAction(headers, expected, action);

test('same-origin admin action: accepts exactly the configured origin and action', () => {
  assert.equal(check(ok), true);
  assert.equal(check({ ...ok, 'sec-fetch-site': 'same-origin' }), true);
});

test('same-origin admin action: rejects every deviation', () => {
  assert.equal(check({ 'x-guest-admin-action': 'do-it' }), false, 'origin missing');
  assert.equal(check({ ...ok, origin: 'https://evil.invalid' }), false, 'origin wrong');
  assert.equal(check({ ...ok, origin: origin + '/' }), false, 'origin with slash');
  assert.equal(check({ origin }), false, 'action header missing');
  assert.equal(check({ ...ok, 'x-guest-admin-action': 'other' }), false, 'action wrong');
  assert.equal(check({ ...ok, 'sec-fetch-site': 'cross-site' }), false, 'cross-site');
  assert.equal(check({ ...ok, 'sec-fetch-site': 'same-site' }), false, 'same-site');
  assert.equal(check({ ...ok, 'sec-fetch-site': 'none' }), false, 'none');
  assert.equal(check({ ...ok, origin: ['https://admin.test.invalid', 'https://x.invalid'] }), false, 'array origin');
});

test('same-origin admin action: unconfigured or empty expected origin never matches', () => {
  assert.equal(isSameOriginAdminAction(ok, undefined, 'do-it'), false);
  assert.equal(isSameOriginAdminAction({ origin: '', 'x-guest-admin-action': 'do-it' }, '', 'do-it'), false);
  assert.equal(isSameOriginAdminAction({ 'x-guest-admin-action': 'do-it' }, undefined, 'do-it'), false);
});
