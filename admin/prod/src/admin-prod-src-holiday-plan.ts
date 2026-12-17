/**
 * Decision logic of the holiday approval (no database access, unit-tested).
 * See admin-prod-src-holiday-approval.ts for the paths.
 */
export const HOLIDAY_HOURS = 720;
/** A request can be approved for 7 days. */
export const REQUEST_VALIDITY_MS = 7 * 24 * 3600_000;
export type HolidayMode = 'before_activation' | 'extend' | 'reactivate';
const time = (value: unknown): number => value == null ? NaN : new Date(value as string).getTime();

/** Pure decision: which approval path applies to this state (null = no approval possible). */
export function holidayApprovalPlan(row: Record<string, unknown>, now = Date.now()):
  { mode: HolidayMode; newExpiresAt: Date | null; durationHours: number | null } | { mode: null; reason: string } {
  const requested = time(row.holiday_requested_at);
  if (!Number.isFinite(requested)) return { mode: null, reason: 'not_requested' };
  if (row.holiday_decision != null) return { mode: null, reason: 'decided' };
  if (row.is_holiday_guest === true) return { mode: null, reason: 'already_holiday' };
  if (requested + REQUEST_VALIDITY_MS <= now) return { mode: null, reason: 'request_expired' };
  if (row.has_prior_access !== true) {
    if ((row.status === 'pending' || row.status === 'verified') && row.access_revoked_at == null) {
      return { mode: 'before_activation', newExpiresAt: null, durationHours: null };
    }
    return { mode: null, reason: 'access_not_available' };
  }
  const start = time(row.access_start), deadline = time(row.deadline);
  if (!Number.isFinite(start) || !Number.isFinite(deadline)) return { mode: null, reason: 'access_not_available' };
  const target = start + HOLIDAY_HOURS * 3600_000;
  if (row.status === 'verified' && row.access_revoked_at == null && row.has_active_access === true && deadline > now) {
    const durationHours = Math.round((target - deadline) / 3600_000);
    if (durationHours < 1) return { mode: null, reason: 'already_longer' };
    if (durationHours > HOLIDAY_HOURS) return { mode: null, reason: 'access_not_available' };
    return { mode: 'extend', newExpiresAt: new Date(deadline + durationHours * 3600_000), durationHours };
  }
  const cleanedUp = row.status === 'cancelled' && row.access_revoked_at != null &&
    row.cleanup_type === 'revoke_access' && row.cleanup_status === 'succeeded' &&
    row.cleanup_actor === 'system:expiry-cleanup' && row.cleanup_completed_at != null &&
    row.has_active_login === false && deadline <= now && deadline + 10 * 24 * 3600_000 > now;
  if (cleanedUp) {
    if (target <= now + 3600_000) return { mode: null, reason: 'already_longer' };
    return { mode: 'reactivate', newExpiresAt: new Date(target), durationHours: null };
  }
  return { mode: null, reason: 'access_not_available' };
}
