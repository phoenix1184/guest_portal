import assert from 'node:assert/strict';
import test from 'node:test';
import { config, parseAdminUrl } from '../../../prod/src/prod-src-config.js';
import { buildGuestActivationMessage, holidayApprovalUrl } from '../../../prod/src/lib/prod-src-lib-gotify.js';

const input = (overrides: Record<string, unknown> = {}) => ({
  registrationId: 42, deviceId: 7, fullName: 'Fixture Guest', email: 'guest@example.test',
  clientMac: 'AA:BB:CC:DD:EE:FF', clientIp: '192.168.10.50', registrationMethod: 'email',
  isHolidayGuest: false, accessDurationHours: 24, requestType: 'initial' as const,
  activeDeviceCount: 1, maxDevices: 0, activatedAt: new Date('2030-01-01T12:00:00Z'),
  endsAt: new Date('2030-01-02T12:00:00Z'), ...overrides
});

function withAdminUrl(value: string, fn: () => void) {
  const previous = config.gotify.adminUrl;
  config.gotify.adminUrl = value;
  try { fn(); } finally { config.gotify.adminUrl = previous; }
}

test('holiday request: GUEST_ADMIN_PUBLIC_URL only accepts plain https URLs', () => {
  assert.equal(parseAdminUrl(''), '');
  assert.equal(parseAdminUrl('https://gast-admin.example.test/'), 'https://gast-admin.example.test');
  assert.equal(parseAdminUrl('https://example.test/admin/'), 'https://example.test/admin');
  assert.equal(parseAdminUrl('http://localhost:3001'), 'http://localhost:3001');
  for (const bad of ['http://gast-admin.example.test', 'https://user:pw@example.test', 'https://example.test/?x=1',
    'https://example.test/#a', 'javascript:alert(1)', 'not a url']) {
    assert.throws(() => parseAdminUrl(bad), /GUEST_ADMIN_PUBLIC_URL/, bad);
  }
});

test('holiday request: the notification links to the approval only for an open request', () => {
  withAdminUrl('https://gast-admin.example.test', () => {
    const requested = buildGuestActivationMessage(input({ holidayRequested: true }));
    assert.equal(requested.clickUrl, 'https://gast-admin.example.test/holiday/42');
    assert.ok(requested.message.includes('(https://gast-admin.example.test/holiday/42)'));
    const plain = buildGuestActivationMessage(input());
    assert.equal(plain.clickUrl, undefined);
    assert.doesNotMatch(plain.message, /holiday\/42/);
    assert.equal(holidayApprovalUrl({ registrationId: 0, holidayRequested: true }), null);
  });
  withAdminUrl('', () => {
    const requested = buildGuestActivationMessage(input({ holidayRequested: true }));
    assert.equal(requested.clickUrl, undefined);
    assert.doesNotMatch(requested.message, /https?:/);
  });
});
