import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';

export type OtpBudget = { key: string; maximum: number; seconds: number; alert?: string };

// Operator alarm for the shared (global) budgets: one drained by a single guest blocks everyone (audit F1).
export type BudgetAlertLevel = 'warn' | 'full';
export type BudgetAlert = { label: string; level: BudgetAlertLevel; used: number; maximum: number };
let alertHandler: ((alert: BudgetAlert) => void) | undefined;
export function setBudgetAlertHandler(handler?: (alert: BudgetAlert) => void): void { alertHandler = handler; }

/** Fires exactly once per window: on the request that reaches 80 % and on the one that fills the budget. */
export function budgetAlertLevel(used: number, maximum: number): BudgetAlertLevel | null {
  if (used === maximum) return 'full';
  if (maximum >= 5 && used === Math.ceil(maximum * 0.8)) return 'warn';
  return null;
}

export function notifyBudgetAlerts(reached: { label: string; used: number; maximum: number }[]): void {
  for (const entry of reached) {
    const level = budgetAlertLevel(entry.used, entry.maximum);
    if (!level) continue;
    try { alertHandler?.({ label: entry.label, level, used: entry.used, maximum: entry.maximum }); } catch { /* alarm must not change the flow */ }
  }
}
export type BudgetResult = { allowed: true } | { allowed: false; retryAfter: number };

export function budgetKey(secret: string, scope: string, values: string[]): string {
  if (!/^[a-fA-F0-9]{64}$/.test(secret)) throw new Error('Invalid OTP budget key');
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(JSON.stringify(['guest-portal-otp-budget-v1', scope, ...values]))
    .digest('hex');
}

export type EmailSendLimits = { maxPerHour: number; maxPerDay: number };

export function sendBudgets(
  secret: string, email: string, mac: string,
  limits: EmailSendLimits = { maxPerHour: 100, maxPerDay: 500 }
): OtpBudget[] {
  if (!limits || [limits.maxPerHour, limits.maxPerDay].some(value => !Number.isSafeInteger(value) || value < 1 || value > 2147483647)) {
    throw new Error('Invalid global email send limits');
  }
  return [
    { key: budgetKey(secret, 'send-email-minute', [email]), maximum: 1, seconds: 60 },
    { key: budgetKey(secret, 'send-mac-minute', [mac]), maximum: 1, seconds: 60 },
    { key: budgetKey(secret, 'send-email-hour', [email]), maximum: 5, seconds: 3600 },
    { key: budgetKey(secret, 'send-mac-hour', [mac]), maximum: 5, seconds: 3600 },
    { key: budgetKey(secret, 'send-global-hour', []), maximum: limits.maxPerHour, seconds: 3600, alert: 'E-Mail-Codes pro Stunde' },
    { key: budgetKey(secret, 'send-global-day', []), maximum: limits.maxPerDay, seconds: 86400, alert: 'E-Mail-Codes pro Tag' }
  ];
}

export function verificationBudgets(
  secret: string, email: string, mac: string, otpId: number
): OtpBudget[] {
  if (!Number.isSafeInteger(otpId) || otpId < 1) throw new Error('Invalid OTP identity');
  return [
    { key: budgetKey(secret, 'verify-otp', [String(otpId)]), maximum: 5, seconds: 86400 },
    { key: budgetKey(secret, 'verify-email-mac', [email, mac]), maximum: 5, seconds: 900 },
    { key: budgetKey(secret, 'verify-email', [email]), maximum: 30, seconds: 900 },
    { key: budgetKey(secret, 'verify-mac', [mac]), maximum: 30, seconds: 900 }
  ];
}

export async function reserveOtpBudgets(pool: Pool, budgets: OtpBudget[]): Promise<BudgetResult> {
  if (!budgets.length || budgets.length > 8) throw new Error('Invalid OTP budgets');
  const ordered = [...budgets].sort((a, b) => a.key.localeCompare(b.key));
  const keys = new Set<string>();
  for (const budget of ordered) {
    if (!/^[a-f0-9]{64}$/.test(budget.key) || keys.has(budget.key) ||
        !Number.isSafeInteger(budget.maximum) || budget.maximum < 1 ||
        !Number.isSafeInteger(budget.seconds) || budget.seconds < 1 || budget.seconds > 86400) {
      throw new Error('Invalid OTP budget');
    }
    keys.add(budget.key);
  }
  const reached: { label: string; used: number; maximum: number }[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    for (const budget of ordered) {
      const result = await client.query(`
        INSERT INTO public.email_otp_security_budgets AS b (budget_key, used, expires_at)
        VALUES ($1, 1, clock_timestamp() + $2::integer * interval '1 second')
        ON CONFLICT (budget_key) DO UPDATE SET
          used = CASE WHEN b.expires_at <= clock_timestamp() THEN 1 ELSE b.used + 1 END,
          expires_at = CASE WHEN b.expires_at <= clock_timestamp()
            THEN clock_timestamp() + $2::integer * interval '1 second' ELSE b.expires_at END
        WHERE b.expires_at <= clock_timestamp() OR b.used < $3::integer
        RETURNING used
      `, [budget.key, budget.seconds, budget.maximum]);
      if (result.rows.length === 0) {
        const retry = await client.query(`
          SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (expires_at - clock_timestamp()))))::integer
            AS retry_after
          FROM public.email_otp_security_budgets WHERE budget_key = $1
        `, [budget.key]);
        const retryAfter = Number(retry.rows[0]?.retry_after ?? budget.seconds);
        await client.query('ROLLBACK');
        return { allowed: false, retryAfter };
      }
      if (budget.alert) reached.push({ label: budget.alert, used: Number(result.rows[0].used), maximum: budget.maximum });
    }
    await client.query('COMMIT');
    notifyBudgetAlerts(reached);
    return { allowed: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
