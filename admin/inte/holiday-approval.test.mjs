import { readServerSource } from './server-source.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { holidayApprovalPlan, HOLIDAY_HOURS } from '../dist/admin-prod-src-holiday-plan.js';

const HOUR = 3600_000, now = Date.parse('2030-01-10T12:00:00Z');
const at = hours => new Date(now + hours * HOUR).toISOString();
const base = (overrides = {}) => ({
  holiday_requested_at: at(-1), holiday_decision: null, is_holiday_guest: false,
  status: 'verified', access_revoked_at: null, has_prior_access: true, has_active_access: true,
  has_active_login: true, access_start: at(-1), deadline: at(23), ...overrides
});

test('holiday plan: running access is extended to access start + 30 days', () => {
  const plan = holidayApprovalPlan(base(), now);
  assert.equal(plan.mode, 'extend');
  assert.equal(plan.durationHours, HOLIDAY_HOURS - 24);
  assert.equal(plan.newExpiresAt.toISOString(), at(-1 + HOLIDAY_HOURS));
  // an earlier admin extension shortens the remaining approval
  assert.equal(holidayApprovalPlan(base({ deadline: at(47) }), now).durationHours, HOLIDAY_HOURS - 48);
});

test('holiday plan: no device yet, expired + cleaned up, and the closed cases', () => {
  assert.equal(holidayApprovalPlan(base({ has_prior_access: false, has_active_access: false, has_active_login: false,
    access_start: null, deadline: null, status: 'pending' }), now).mode, 'before_activation');
  const expired = base({ status: 'cancelled', access_revoked_at: at(-1), has_active_access: false, has_active_login: false,
    access_start: at(-30), deadline: at(-6), cleanup_type: 'revoke_access', cleanup_status: 'succeeded',
    cleanup_actor: 'system:expiry-cleanup', cleanup_completed_at: at(-5), holiday_requested_at: at(-30) });
  const plan = holidayApprovalPlan(expired, now);
  assert.equal(plan.mode, 'reactivate');
  assert.equal(plan.newExpiresAt.toISOString(), at(-30 + HOLIDAY_HOURS));
  // a manual lock is no automatic expiry: no approval through reactivation
  assert.equal(holidayApprovalPlan({ ...expired, cleanup_actor: 'admin@example.test' }, now).mode, null);
  const cases = [
    [{ holiday_requested_at: null }, 'not_requested'],
    [{ holiday_decision: 'rejected' }, 'decided'],
    [{ holiday_decision: 'approved' }, 'decided'],
    [{ is_holiday_guest: true }, 'already_holiday'],
    [{ holiday_requested_at: at(-24 * 7 - 1) }, 'request_expired'],
    [{ deadline: at(HOLIDAY_HOURS) }, 'already_longer'],
    [{ status: 'verified', access_revoked_at: at(-1), has_active_access: false }, 'access_not_available']
  ];
  for (const [overrides, reason] of cases) {
    const result = holidayApprovalPlan(base(overrides), now);
    assert.equal(result.mode, null, JSON.stringify(overrides));
    assert.equal(result.reason, reason, JSON.stringify(overrides));
  }
});

test('holiday approval routes require the admin action header, same origin and confirmation', () => {
  const source = readFileSync(new URL('../prod/src/admin-prod-src-holiday-approval.ts', import.meta.url), 'utf8');
  assert.match(source, /checkAction\(request, 'approve-holiday'\)/);
  assert.match(source, /checkAction\(request, 'reject-holiday'\)/);
  assert.match(source, /body\?\.confirmed !== true/);
  assert.match(source, /request\.body\?\.confirmed !== true/);
  const server = readServerSource('ts');
  assert.match(server, /registerHolidayApprovalRoutes\(app\)/);
  // the Gotify deep link only opens the entry; a decision always needs the button and a confirmation
  assert.match(server, /URLSearchParams\(window\.location\.search\)\.get\("registration"\)/);
  assert.doesNotMatch(server.slice(server.indexOf('Deep link from the Gotify'), server.indexOf('Deep link from the Gotify') + 1500), /sendHolidayDecision/);
});

test('holiday approval page: opening it never decides, the buttons call the protected API', () => {
  const source = readFileSync(new URL('../prod/src/admin-prod-src-holiday-approval.ts', import.meta.url), 'utf8');
  const pageSource = source.slice(source.indexOf('export async function holidayApprovalPageBody'));
  assert.match(pageSource, /<script src="\/admin-holiday\.js"><\/script>`;/);
  assert.doesNotMatch(pageSource, /nonce/);
  assert.match(pageSource, /export function holidayApprovalBrowserScript\(prelude: string\)/);
  // on load only the state is read (GET); decisions are POSTs triggered by the buttons
  const onLoad = pageSource.slice(pageSource.indexOf('async function load()'), pageSource.indexOf('async function decide('));
  assert.doesNotMatch(onLoad, /method: "POST"/);
  assert.match(pageSource, /approve\.addEventListener\("click", \(\) => void decide\("approve"\)\)/);
  assert.match(pageSource, /"X-Guest-Admin-Action": yes \? "approve-holiday" : "reject-holiday"/);
  assert.doesNotMatch(pageSource, /innerHTML/);
  const server = readServerSource('ts');
  assert.match(server, /app\.get<\{ Params: \{ registrationId: string \} \}>\("\/holiday\/:registrationId"/);
  assert.match(server, /\^\[1-9\]\[0-9\]\{0,9\}\$/);
});
