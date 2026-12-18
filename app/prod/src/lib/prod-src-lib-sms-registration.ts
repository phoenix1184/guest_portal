import { PublicHttpError } from "./prod-src-lib-http-errors.js";
import { createHmac, randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { SmsConfig } from "./prod-src-lib-sms-config.js";
import { SmsSendError, type SmsSender } from "./prod-src-lib-sms.js";
import { createSmsOtp, hashSmsOtp, normalizeSmsOtp, verifySmsOtp } from "./prod-src-lib-sms-otp-crypto.js";
import { createSmsOtpMessage } from "./prod-src-lib-sms-message.js";
import { checkSmsPhonePolicy } from "./prod-src-lib-sms-phone-policy.js";
import {
  SmsDeviceAuthorizationError, type SmsDeviceAuthorization
} from "./prod-src-lib-sms-device-authorization.js";
import { t } from "./prod-src-lib-i18n.js";
import { notifyBudgetAlerts } from "./prod-src-lib-otp-security-budget.js";

// SMS registration flow: request -> challenge (HMAC only) -> provider dispatch -> code verification
// -> device-bound activation. The provider only delivers; generation and verification stay here.

export type EnabledSmsConfig = Extract<SmsConfig, { enabled: true }>;
export type SmsFlowLogger = Pick<FastifyBaseLogger, "info" | "warn" | "error" | "debug">;
export type SmsAccessActivator = (registrationId: number, deviceId: number) => Promise<unknown>;

export type SmsRegistrationDeps = {
  pool: Pool;
  sms: EnabledSmsConfig;
  sender: SmsSender;
  authorizeDevice: SmsDeviceAuthorization;
  activate: SmsAccessActivator;
  guestWifiSsid: string;
  publicBaseUrl: string;
  maxDevicesPerAccess: number;
  locale: string;
  logger?: SmsFlowLogger;
};

export type SmsFlowReason =
  | "input_invalid"
  | "country_not_allowed"
  | "device_not_authorized"
  | "device_already_active"
  | "device_limit_reached"
  | "rate_limited"
  | "sms_rejected"
  | "sms_unavailable"
  | "challenge_not_found"
  | "challenge_cancelled"
  | "challenge_superseded"
  | "code_invalid"
  | "code_expired"
  | "code_locked"
  | "code_already_used"
  | "registration_inactive"
  | "activation_failed"
  | "temporarily_unavailable";

export class SmsFlowError extends Error {
  constructor(
    public readonly reason: SmsFlowReason,
    public readonly statusCode: number,
    message: string,
    public readonly extra: { retryAfter?: number; attemptsRemaining?: number; registrationId?: number; deviceId?: number } = {}
  ) {
    super(message);
    this.name = "SmsFlowError";
  }
}

export type SmsChallengeIssued = {
  status: "ok";
  challengeId: string;
  registrationId: number;
  deviceId: number;
  purpose: "initial_registration" | "additional_device";
  codeLength: number;
  expiresAt: string;
  delivery: "accepted" | "uncertain";
};

export type SmsChallengeVerified = {
  status: "ok";
  registrationId: number;
  deviceId: number;
  purpose: "initial_registration" | "additional_device";
  connection: unknown;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeSmsPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let phone = value.trim().replace(/[\s().\-/]/g, "");
  if (phone.startsWith("00")) phone = `+${phone.slice(2)}`;
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export function normalizeSmsClientMac(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const mac = value.trim().toUpperCase().replaceAll("-", ":");
  return /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) ? mac : null;
}

export type SmsBudget = { key: string; maximum: number; seconds: number; alert?: string };

export function smsVerificationBudgets(sms: EnabledSmsConfig, phone: string, clientMac: string): SmsBudget[] {
  return [
    { key: smsBudgetKey(sms.otpHmacSecret, "verify-phone-device", [phone, clientMac]),
      maximum: sms.otpMaxAttempts, seconds: 900 },
    { key: smsBudgetKey(sms.otpHmacSecret, "verify-phone", [phone]),
      maximum: sms.otpMaxAttempts * 6, seconds: 900 },
    { key: smsBudgetKey(sms.otpHmacSecret, "verify-device", [clientMac]),
      maximum: sms.otpMaxAttempts * 6, seconds: 900 }
  ];
}

export function smsBudgetKey(secret: string, scope: string, values: string[]): string {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["guest-portal-sms-budget-v1", scope, ...values]))
    .digest("hex");
}

export function smsSendBudgets(sms: EnabledSmsConfig, phone: string, clientMac: string): SmsBudget[] {
  return [
    { key: smsBudgetKey(sms.otpHmacSecret, "send-phone-cooldown", [phone]), maximum: 1, seconds: sms.resendCooldownSeconds },
    { key: smsBudgetKey(sms.otpHmacSecret, "send-phone-hour", [phone]), maximum: sms.sendMaxPerPhoneHour, seconds: 3600 },
    { key: smsBudgetKey(sms.otpHmacSecret, "send-device-hour", [clientMac]), maximum: sms.sendMaxPerDeviceHour, seconds: 3600 },
    { key: smsBudgetKey(sms.otpHmacSecret, "send-global-hour", []), maximum: sms.sendMaxPerHour, seconds: 3600, alert: "sms-hour" },
    { key: smsBudgetKey(sms.otpHmacSecret, "send-global-day", []), maximum: sms.sendMaxPerDay, seconds: 86400, alert: "sms-day" }
  ];
}

export async function reserveSmsBudgets(
  pool: Pool, budgets: SmsBudget[]
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  if (!budgets.length || budgets.length > 8) throw new Error("Invalid SMS budgets");
  const ordered = [...budgets].sort((a, b) => a.key.localeCompare(b.key));
  const seen = new Set<string>();
  for (const budget of ordered) {
    if (!/^[a-f0-9]{64}$/.test(budget.key) || seen.has(budget.key) ||
        !Number.isSafeInteger(budget.maximum) || budget.maximum < 1 ||
        !Number.isSafeInteger(budget.seconds) || budget.seconds < 1 || budget.seconds > 86400) {
      throw new Error("Invalid SMS budget");
    }
    seen.add(budget.key);
  }
  const reached: { label: string; used: number; maximum: number }[] = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    for (const budget of ordered) {
      const result = await client.query(`
        INSERT INTO public.sms_otp_security_budgets AS b (budget_key, used, expires_at)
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
          SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (expires_at - clock_timestamp()))))::integer AS retry_after
          FROM public.sms_otp_security_budgets WHERE budget_key = $1
        `, [budget.key]);
        await client.query("ROLLBACK");
        return { allowed: false, retryAfter: Number(retry.rows[0]?.retry_after ?? budget.seconds) };
      }
      if (budget.alert) reached.push({ label: budget.alert, used: Number(result.rows[0].used), maximum: budget.maximum });
    }
    await client.query("COMMIT");
    notifyBudgetAlerts(reached);
    return { allowed: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function safeLog(logger: SmsFlowLogger | undefined, level: "debug" | "info" | "warn" | "error",
  fields: Record<string, unknown>, message: string): void {
  try { logger?.[level](fields, message); } catch { /* logging must not change the flow */ }
}

export async function requestSmsChallenge(deps: SmsRegistrationDeps, input: {
  phone?: unknown; fullName?: unknown; isHolidayGuest?: unknown; clientMac?: unknown; clientIp?: string | null;
}): Promise<SmsChallengeIssued> {
  const phone = normalizeSmsPhone(input.phone);
  const clientMac = normalizeSmsClientMac(input.clientMac);
  if ((input.fullName !== undefined &&
      (typeof input.fullName !== "string" ||
        /[\u0000-\u001f\u007f]/.test(input.fullName) ||
        input.fullName.trim().length > 200)) ||
      (input.isHolidayGuest !== undefined && typeof input.isHolidayGuest !== "boolean")) {
    throw new SmsFlowError("input_invalid", 400,
      t("msg.invalid_registration_data_check_name_access"));
  }
  const fullName = typeof input.fullName === "string"
    ? input.fullName.trim() || null : null;
  const isHolidayGuest = input.isHolidayGuest === true;
  if (!phone) {
    throw new SmsFlowError("input_invalid", 400,
      t("msg.enter_valid_mobile_number_in_international"));
  }
  if (!clientMac) {
    throw new SmsFlowError("input_invalid", 400,
      t("msg.open_guest_portal_directly_in_guest"));
  }

  const phonePolicy = checkSmsPhonePolicy(phone, deps.sms.allowedCountries);
  if (!phonePolicy.allowed) {
    if (phonePolicy.reason === "country_not_allowed") {
      throw new SmsFlowError("country_not_allowed", 403,
        t("msg.sms_delivery_not_enabled_country_mobile"));
    }
    throw new SmsFlowError("input_invalid", 400,
      t("msg.check_mobile_number_length_number_format"));
  }

  try {
    await deps.authorizeDevice({ clientMac, clientIp: input.clientIp ?? null });
  } catch (error) {
    if (error instanceof SmsDeviceAuthorizationError && error.reason === "device_not_authorized") {
      safeLog(deps.logger, "warn", { event: "guest_sms_device_rejected", reason: "device_not_authorized" }, "SMS device authorization rejected");
      throw new SmsFlowError("device_not_authorized", 403,
        t("msg.open_guest_portal_directly_in_guest"));
    }
    safeLog(deps.logger, "error", { event: "guest_sms_device_check_failed", reason: "device_check_unavailable" }, "SMS device check unavailable");
    throw new SmsFlowError("temporarily_unavailable", 503,
      t("msg.device_check_temporarily_unavailable_try_again"));
  }

  const active = await deps.pool.query(`
    SELECT d.id FROM public.registration_devices d
    JOIN public.registrations r ON r.id = d.registration_id
    WHERE d.client_mac = $1 AND d.status = 'active' AND r.access_revoked_at IS NULL
      AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
    LIMIT 1`, [clientMac]);
  if (active.rows.length) {
    throw new SmsFlowError("device_already_active", 409,
      t("msg.active_guest_wi_fi_access_already"));
  }

  let budget: Awaited<ReturnType<typeof reserveSmsBudgets>>;
  try {
    budget = await reserveSmsBudgets(deps.pool, smsSendBudgets(deps.sms, phone, clientMac));
  } catch (error) {
    safeLog(deps.logger, "error", { event: "guest_sms_send_budget_failed", reason: "budget_unavailable" }, "SMS send budget unavailable");
    throw new SmsFlowError("temporarily_unavailable", 503,
      t("msg.requesting_code_temporarily_unavailable_try_again"));
  }
  if (!budget.allowed) {
    throw new SmsFlowError("rate_limited", 429,
      t("msg.too_many_code_requests_wait_before"), { retryAfter: budget.retryAfter });
  }

  const challengeId = randomUUID();
  const code = createSmsOtp(deps.sms.otpLength);
  const text = createSmsOtpMessage({
    guestWifiSsid: deps.guestWifiSsid, publicBaseUrl: deps.publicBaseUrl, code, otpLength: deps.sms.otpLength
  });
  const codeHash = hashSmsOtp(code, challengeId, deps.sms.otpHmacSecret);

  const issued = await inTransaction(deps.pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('guest-portal:sms-phone'), hashtext($1))", [phone]);
    const existing = await client.query<{ id: number; active_count: number }>(`
      SELECT r.id,
        (SELECT count(*) FROM public.registration_devices x
          WHERE x.registration_id = r.id AND x.status = 'active')::integer AS active_count
      FROM public.registrations r
      WHERE r.phone = $1 AND r.registration_method = 'sms'
        AND (r.status = 'verified' OR (r.status = 'pending' AND EXISTS (
          SELECT 1 FROM public.registration_devices own WHERE own.registration_id = r.id AND own.client_mac = $2)))
        AND r.access_revoked_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
      ORDER BY r.id DESC LIMIT 1`, [phone, clientMac]);
    let registrationId: number;
    let purpose: "initial_registration" | "additional_device" = "initial_registration";
    let found = existing.rows[0];
    if (found) {
      const selectedRegistrationId = found.id;
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [selectedRegistrationId]);
      const refreshed = await client.query<{ id: number; active_count: number }>(`
        SELECT r.id,
          (SELECT count(*) FROM public.registration_devices x
            WHERE x.registration_id=r.id AND x.status='active')::integer AS active_count
        FROM public.registrations r
        WHERE r.id=$1 AND r.phone=$2 AND r.registration_method='sms'
          AND (r.status='verified' OR (r.status='pending' AND EXISTS (
            SELECT 1 FROM public.registration_devices own WHERE own.registration_id=r.id AND own.client_mac=$3)))
          AND r.access_revoked_at IS NULL
          AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        FOR UPDATE OF r`, [selectedRegistrationId, phone, clientMac]);
      found = refreshed.rows[0];
      if (!found) {
        throw new SmsFlowError("registration_inactive", 409,
          t("msg.registration_no_longer_active_request_code"));
      }
    }
    if (found) {
      registrationId = found.id;
      if (found.active_count > 0) {
        purpose = "additional_device";
        if (deps.maxDevicesPerAccess > 0 && found.active_count >= deps.maxDevicesPerAccess) {
          throw new SmsFlowError("device_limit_reached", 409,
            t("msg.maximum_number_additional_devices_guest_wi"));
        }
      }
    } else {
      const created = await client.query<{ id: number }>(`
        INSERT INTO public.registrations
          (phone, full_name, client_mac, registration_method, locale, status, is_holiday_guest, access_duration_hours,
           holiday_requested_at)
        VALUES ($1, $2, $3, 'sms', $4, 'pending', false, 24, CASE WHEN $5 THEN clock_timestamp() END) RETURNING id`,
        // Self-service always starts with 24 hours; 30 days are only a request for the administrator.
        [phone, fullName, clientMac, deps.locale, isHolidayGuest]);
      registrationId = created.rows[0]!.id;
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [registrationId]);
    }
    const device = await client.query<{ id: number }>(`
      INSERT INTO public.registration_devices (registration_id, client_mac, status, request_type, requested_at, last_ip)
      VALUES ($1, $2, 'pending', $3, clock_timestamp(), $4)
      ON CONFLICT (registration_id, client_mac) DO UPDATE SET
        status = 'pending', request_type = EXCLUDED.request_type, requested_at = EXCLUDED.requested_at,
        last_ip = EXCLUDED.last_ip, updated_at = clock_timestamp()
      WHERE public.registration_devices.status <> 'active'
      RETURNING id`,
      [registrationId, clientMac, purpose === "additional_device" ? "additional" : "initial", input.clientIp ?? null]);
    const deviceId = device.rows[0]?.id;
    if (!deviceId) {
      throw new SmsFlowError("device_already_active", 409,
        t("msg.active_guest_wi_fi_access_already"));
    }
    const retired = await client.query<{ id: string; status: string }>(`
      UPDATE public.sms_otp_challenges
      SET status = CASE WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END,
        updated_at = clock_timestamp()
      WHERE device_id = $1 AND status = 'pending'
      RETURNING id, status`, [deviceId]);
    const inserted = await client.query<{ expires_at: Date }>(`
      INSERT INTO public.sms_otp_challenges
        (id, registration_id, device_id, phone, code_hash, code_length, purpose, max_attempts,
         expires_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
        clock_timestamp() + $9::integer * interval '1 minute', clock_timestamp(), clock_timestamp())
      RETURNING expires_at`,
      [challengeId, registrationId, deviceId, phone, codeHash, deps.sms.otpLength, purpose,
        deps.sms.otpMaxAttempts, deps.sms.otpTtlMinutes]);
    return { registrationId, deviceId, purpose, expiresAt: inserted.rows[0]!.expires_at,
      retiredChallenges: retired.rows.map(row => ({ id: row.id, status: row.status })) };
  });

  // Report only committed transitions, independently of the following provider call.
  for (const previous of issued.retiredChallenges) {
    const replaced = previous.status === "cancelled";
    safeLog(deps.logger, replaced ? "info" : "debug", {
      event: replaced ? "guest_sms_challenge_replaced" : "guest_sms_challenge_expired",
      previousChallengeId: previous.id, challengeId,
      registrationId: issued.registrationId, deviceId: issued.deviceId,
      purpose: issued.purpose, registrationMethod: "sms",
      phase: "challenge_committed", outcome: "succeeded",
      reason: replaced ? "new_challenge_requested" : "expired_before_new_request"
    }, "Previous SMS challenge retired");
  }

  let delivery: "accepted" | "uncertain";
  try {
    await deps.sender.send({ to: phone, text, reference: challengeId });
    const accepted = await deps.pool.query(`
      UPDATE public.sms_otp_challenges SET dispatch_status = 'accepted', accepted_at = clock_timestamp(),
        updated_at = clock_timestamp() WHERE id = $1 AND dispatch_status = 'pending' AND status = 'pending'`, [challengeId]);
    // A newer request retired this challenge while the SMS was in flight: do not report success.
    if (accepted.rowCount !== 1) throw new SmsFlowError("challenge_superseded", 409, t("msg.code_request_no_longer_active"));
    delivery = "accepted";
  } catch (error) {
    if (error instanceof SmsFlowError) throw error;
    const code = error instanceof SmsSendError ? error.code : "sms_outcome_unknown";
    if (code === "sms_outcome_unknown") {
      // The provider may still deliver: keep the challenge verifiable, never treat it as verified.
      const unknown = await deps.pool.query(`
        UPDATE public.sms_otp_challenges SET dispatch_status = 'outcome_unknown', updated_at = clock_timestamp()
        WHERE id = $1 AND dispatch_status = 'pending' AND status = 'pending'`, [challengeId]);
      if (unknown.rowCount !== 1) throw new SmsFlowError("challenge_superseded", 409, t("msg.code_request_no_longer_active"));
      delivery = "uncertain";
    } else {
      await deps.pool.query(`
        UPDATE public.sms_otp_challenges SET status = 'cancelled', dispatch_status = 'rejected',
          updated_at = clock_timestamp() WHERE id = $1`, [challengeId]);
      safeLog(deps.logger, "warn", { event: "guest_sms_challenge_dispatch_failed", challengeId,
        registrationId: issued.registrationId, deviceId: issued.deviceId,
        registrationMethod: "sms", phase: "dispatch", outcome: "failed", reason: code },
        "SMS challenge could not be dispatched");
      if (code === "sms_rejected") {
        throw new SmsFlowError("sms_rejected", 502,
          t("msg.sms_could_not_delivered_number_check"));
      }
      throw new SmsFlowError("sms_unavailable", 503,
        t("msg.sms_delivery_temporarily_unavailable_try_again"));
    }
  }

  safeLog(deps.logger, delivery === "accepted" ? "info" : "warn", {
    event: "guest_sms_challenge_issued", challengeId, registrationId: issued.registrationId,
    deviceId: issued.deviceId, purpose: issued.purpose, delivery,
    registrationMethod: "sms", phase: "verification_requested",
    outcome: delivery === "accepted" ? "accepted" : "uncertain",
    replacedChallengeCount: issued.retiredChallenges.filter(row => row.status === "cancelled").length,
    expiredChallengeCount: issued.retiredChallenges.filter(row => row.status === "expired").length,
    ...(delivery === "uncertain" ? { reason: "dispatch_outcome_unknown" } : {})
  }, "SMS challenge issued");

  return {
    status: "ok", challengeId, registrationId: issued.registrationId, deviceId: issued.deviceId,
    purpose: issued.purpose, codeLength: deps.sms.otpLength,
    expiresAt: new Date(issued.expiresAt).toISOString(), delivery
  };
}

type ChallengeRow = {
  id: string; registration_id: number; device_id: number; code_hash: string; code_length: number;
  purpose: "initial_registration" | "additional_device"; status: string; dispatch_status: string;
  attempt_count: number; max_attempts: number; expired: boolean; device_status: string;
  registration_status: string; revoked: boolean; registration_expired: boolean;
  registration_method: string; request_type: string;
};

export async function verifySmsChallenge(deps: SmsRegistrationDeps, input: {
  challengeId?: unknown; phone?: unknown; clientMac?: unknown; code?: unknown; clientIp?: string | null;
}): Promise<SmsChallengeVerified> {
  const clientMac = normalizeSmsClientMac(input.clientMac);
  const challengeId = typeof input.challengeId === "string" && uuidPattern.test(input.challengeId)
    ? input.challengeId.toLowerCase() : null;
  const phone = input.challengeId === undefined ? normalizeSmsPhone(input.phone) : null;
  const rawCode = typeof input.code === "string" ? input.code.trim() : "";
  if (!clientMac || (!challengeId && !phone) || rawCode.length < 4 || rawCode.length > 6) {
    throw new SmsFlowError("input_invalid", 400,
      t("msg.sms_code_device_request_mobile_number"));
  }

  // Use the same router-backed source-IP/MAC authorization as code issuance.
  try {
    await deps.authorizeDevice({ clientMac, clientIp: input.clientIp ?? null });
  } catch (error) {
    if (error instanceof SmsDeviceAuthorizationError && error.reason === "device_not_authorized") {
      safeLog(deps.logger, "warn", { event: "guest_sms_device_rejected", reason: "device_not_authorized" }, "SMS device authorization rejected");
      throw new SmsFlowError("device_not_authorized", 403,
        t("msg.open_guest_portal_directly_in_guest"));
    }
    safeLog(deps.logger, "error", { event: "guest_sms_device_check_failed", reason: "device_check_unavailable" }, "SMS device check unavailable");
    throw new SmsFlowError("temporarily_unavailable", 503,
      t("msg.device_check_temporarily_unavailable_try_again"));
  }

  // Select a fixed challenge before reserving persistent verification budgets.
  // Reserve outside the challenge transaction: rejected codes must not roll back
  // budgets, and parallel verifications must not exhaust the pool by nesting leases.
  const candidates = await deps.pool.query<{
    id: string; registration_id: number; phone: string; status: string; dispatch_status: string; expired: boolean;
  }>(`
    SELECT c.id, c.registration_id, c.phone, c.status, c.dispatch_status,
      (c.expires_at <= clock_timestamp()) AS expired
    FROM public.sms_otp_challenges c
    JOIN public.registration_devices d ON d.id = c.device_id AND d.registration_id = c.registration_id
    WHERE d.client_mac = $1 AND ${challengeId ? "c.id = $2::uuid" : "c.phone = $2 AND c.status = 'pending'"}
    ORDER BY c.created_at DESC LIMIT 1`, [clientMac, challengeId ?? phone]);
  const candidate = candidates.rows[0];
  if (!candidate) {
    throw new SmsFlowError("challenge_not_found", 400,
      t("msg.there_no_valid_sms_code_request"));
  }
  if (candidate.status === "pending" && !candidate.expired &&
      ["accepted", "outcome_unknown"].includes(candidate.dispatch_status)) {
    let budget: Awaited<ReturnType<typeof reserveSmsBudgets>>;
    try {
      budget = await reserveSmsBudgets(deps.pool, smsVerificationBudgets(deps.sms, candidate.phone, clientMac));
    } catch {
      safeLog(deps.logger, "error", { event: "guest_sms_verify_budget_failed", reason: "budget_unavailable" },
        "SMS verification budget unavailable");
      throw new SmsFlowError("temporarily_unavailable", 503,
        t("msg.confirmation_temporarily_unavailable_try_again_later"));
    }
    if (!budget.allowed) {
      throw new SmsFlowError("rate_limited", 429,
        t("msg.too_many_confirmation_attempts_wait_before"), { retryAfter: budget.retryAfter });
    }
  }

  const outcome = await inTransaction(deps.pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [candidate.registration_id]);
    await client.query("SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE", [candidate.registration_id]);
    await client.query(`
      SELECT d.id FROM public.registration_devices d
      JOIN public.sms_otp_challenges c ON c.device_id=d.id AND c.registration_id=d.registration_id
      WHERE c.id=$1::uuid AND c.registration_id=$2 AND d.client_mac=$3
      FOR UPDATE OF d`, [candidate.id, candidate.registration_id, clientMac]);
    const rows = await client.query<ChallengeRow>(`
      SELECT c.id, c.registration_id, c.device_id, c.code_hash, c.code_length, c.purpose, c.status,
        c.dispatch_status, c.attempt_count, c.max_attempts, (c.expires_at <= clock_timestamp()) AS expired,
        d.status AS device_status, d.request_type, r.status AS registration_status,
        r.registration_method, (r.access_revoked_at IS NOT NULL) AS revoked,
        (r.expires_at IS NOT NULL AND r.expires_at <= clock_timestamp()) AS registration_expired
      FROM public.sms_otp_challenges c
      JOIN public.registration_devices d ON d.id = c.device_id AND d.registration_id = c.registration_id
      JOIN public.registrations r ON r.id = c.registration_id
      WHERE d.client_mac = $1 AND ${challengeId ? "c.id = $2::uuid" : "c.phone = $2 AND c.status = 'pending'"} AND c.id = $3::uuid
      ORDER BY c.created_at DESC LIMIT 1
      FOR UPDATE OF c`, [clientMac, challengeId ?? phone, candidate.id]);
    const row = rows.rows[0];
    if (!row || (row.dispatch_status !== "accepted" && row.dispatch_status !== "outcome_unknown")) {
      return { kind: "error" as const, error: new SmsFlowError("challenge_not_found", 400,
        t("msg.there_no_valid_sms_code_request")) };
    }
    if (row.status === "consumed") {
      return { kind: "error" as const, error: new SmsFlowError("code_already_used", 400,
        t("msg.sms_code_has_already_been_used")) };
    }
    if (row.status === "cancelled") {
      return { kind: "error" as const, error: new SmsFlowError("challenge_cancelled", 400,
        t("msg.sms_code_has_been_replaced_by")) };
    }
    if (row.status === "locked") {
      return { kind: "error" as const, error: new SmsFlowError("code_locked", 429,
        t("msg.too_many_incorrect_entries_request_new")) };
    }
    if (row.status === "expired" || row.expired) {
      if (row.status === "pending") {
        await client.query(`UPDATE public.sms_otp_challenges SET status = 'expired', updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'pending'`, [row.id]);
      }
      return { kind: "error" as const, error: new SmsFlowError("code_expired", 410,
        t("msg.sms_code_has_expired_request_new")) };
    }
    if (row.revoked || row.registration_expired || row.registration_method !== "sms" ||
        !["initial", "additional"].includes(row.request_type) ||
        row.purpose !== (row.request_type === "additional" ? "additional_device" : "initial_registration") ||
        !["pending", "verified"].includes(row.registration_status) ||
        !["pending", "verified"].includes(row.device_status)) {
      return { kind: "error" as const, error: new SmsFlowError("registration_inactive", 409,
        t("msg.registration_no_longer_active")) };
    }
    const normalized = normalizeSmsOtp(rawCode, row.code_length);
    const matches = normalized !== null &&
      verifySmsOtp(normalized, row.code_hash, row.id, deps.sms.otpHmacSecret, row.code_length);
    if (!matches) {
      const attempts = row.attempt_count + 1;
      const locked = attempts >= row.max_attempts;
      await client.query(`UPDATE public.sms_otp_challenges SET attempt_count = $2, status = $3,
        updated_at = clock_timestamp() WHERE id = $1`, [row.id, attempts, locked ? "locked" : "pending"]);
      return { kind: "error" as const, error: locked
        ? new SmsFlowError("code_locked", 429, t("msg.too_many_incorrect_entries_request_new"),
          { attemptsRemaining: 0 })
        : new SmsFlowError("code_invalid", 400, t("msg.sms_code_not_correct"),
          { attemptsRemaining: row.max_attempts - attempts }) };
    }
    await client.query(`UPDATE public.sms_otp_challenges SET status = 'consumed', consumed_at = clock_timestamp(),
      updated_at = clock_timestamp() WHERE id = $1 AND status = 'pending'`, [row.id]);
    await client.query(`UPDATE public.registration_devices SET status = 'verified', verified_at = clock_timestamp(),
      last_ip = $2, updated_at = clock_timestamp() WHERE id = $1`, [row.device_id, input.clientIp ?? null]);
    await client.query(`UPDATE public.registrations SET status = 'verified', verified_at = clock_timestamp(),
      updated_at = clock_timestamp() WHERE id = $1 AND status = 'pending'`, [row.registration_id]);
    return { kind: "verified" as const, registrationId: row.registration_id, deviceId: row.device_id, purpose: row.purpose };
  });

  if (outcome.kind === "error") {
    safeLog(deps.logger, "warn", { event: "guest_sms_verification_rejected",
      challengeId: candidate.id, registrationId: candidate.registration_id,
      registrationMethod: "sms", phase: "verification", outcome: "rejected",
      reason: outcome.error.reason },
      "SMS verification rejected");
    throw outcome.error;
  }
  safeLog(deps.logger, "info", { event: "guest_sms_verified", registrationId: outcome.registrationId,
    deviceId: outcome.deviceId, purpose: outcome.purpose, challengeId: candidate.id,
    registrationMethod: "sms", phase: "verification_committed", outcome: "succeeded"
  }, "Guest phone verified by SMS code");

  let connection: unknown;
  try {
    connection = await deps.activate(outcome.registrationId, outcome.deviceId);
  } catch (error) {
    if (error instanceof PublicHttpError && error.reason === "device_limit_reached") {
      throw new SmsFlowError("device_limit_reached", 409, error.message,
        { registrationId: outcome.registrationId, deviceId: outcome.deviceId });
    }
    safeLog(deps.logger, "error", { event: "guest_sms_activation_failed", registrationId: outcome.registrationId,
      deviceId: outcome.deviceId, reason: "activation_failed" }, "Guest access activation failed after SMS verification");
    throw new SmsFlowError("activation_failed", 502,
      t("msg.mobile_number_has_been_confirmed_but", { guestWifiSsid: deps.guestWifiSsid }),
      { registrationId: outcome.registrationId, deviceId: outcome.deviceId });
  }
  return { status: "ok", registrationId: outcome.registrationId, deviceId: outcome.deviceId,
    purpose: outcome.purpose, connection };
}

export async function expireStaleSmsChallenges(pool: Pool): Promise<number> {
  const result = await pool.query(`UPDATE public.sms_otp_challenges SET status = 'expired', updated_at = clock_timestamp()
    WHERE status = 'pending' AND expires_at <= clock_timestamp()`);
  return result.rowCount ?? 0;
}
