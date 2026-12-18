import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { config } from "../prod-src-config.js";
import { pool, sql, withTransaction } from "../db/prod-src-db-index.js";
import { MikroTikClient } from "../lib/prod-src-lib-mikrotik-client.js";
import { createSmsDeviceAuthorization, SmsDeviceAuthorizationError } from "../lib/prod-src-lib-sms-device-authorization.js";
import { createEmailOtp, hashEmailOtp } from "../lib/prod-src-lib-email-otp-crypto.js";
import { createVerificationToken, sha256 } from "../lib/prod-src-lib-credential-crypto.js";
import { getClientIp, normalizeEmail, normalizeMac, assertDeviceLimit } from "../lib/prod-src-lib-guest-access.js";
import { reserveOtpBudgets, sendBudgets } from "../lib/prod-src-lib-otp-security-budget.js";
import { dispatchOtpEmail, type EmailDispatchResult, type SendOtpEmailInput } from "../lib/prod-src-lib-mail.js";
import { t } from "../lib/prod-src-lib-i18n.js";

type RegisterBody = {
  email?: string; phone?: string; fullName?: string;
  isHolidayGuest?: boolean; clientMac?: string;
};
type RegistrationTransaction = PoolClient;
type RegistrationInput = {
  email: string; phone: string | null; fullName: string | null;
  clientMac: string; clientIp: string | null; requestedHolidayGuest: boolean;
};
type RegistrationPlan = {
  registrationId: number; deviceId: number;
  requestType: "initial" | "additional";
  mail: SendOtpEmailInput;
  event: string;
  replacedPending: Array<{ registrationId: number; deviceId: number }>;
  activeDeviceCount?: number; remainingDeviceSlots?: number | null;
  endsAt?: Date;
};
class RegistrationError extends Error {
  constructor(public readonly statusCode: number, message: string,
    public readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "RegistrationError";
  }
}

function generateOtp(length: number): string {
  return createEmailOtp(length);
}

async function createOtpForDevice(input: {
  registrationId: number; deviceId: number; email: string;
  purpose: "initial_registration" | "additional_device";
}, transaction?: RegistrationTransaction): Promise<{
  otpCode: string; verificationToken: string; expiresAt: Date;
}> {
  const otpCode = generateOtp(config.otp.length);
  const verificationToken = createVerificationToken();
  const replace = async (tx: RegistrationTransaction) => {
    await tx.query(sql`SET LOCAL lock_timeout = '3s'`);
    await tx.query(sql`SET LOCAL statement_timeout = '5s'`);
    await tx.query(sql`SELECT pg_advisory_xact_lock(${input.registrationId}::bigint)`);
    const eligible = await tx.query(sql`
      SELECT d.id FROM public.registrations r
      JOIN public.registration_devices d ON d.registration_id=r.id
      WHERE r.id=${input.registrationId} AND d.id=${input.deviceId}
        AND r.email=${input.email} AND r.registration_method='email'
        AND r.status IN ('pending','verified') AND r.access_revoked_at IS NULL
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND d.status='pending'
      FOR UPDATE OF r,d
    `);
    if (eligible.rows.length !== 1) {
      throw new RegistrationError(409, t("msg.device_request_no_longer_active_start"));
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + config.otp.ttlMinutes * 60_000);
    await tx.query(sql`
      UPDATE email_otps SET consumed = true, consumed_at = ${now}, verify_token_hash = NULL, expires_at = ${new Date(0)}
      WHERE registration_id = ${input.registrationId} AND device_id = ${input.deviceId}
    `);
    const verifyTokenHash = sha256(verificationToken);
    await tx.query(sql`
      INSERT INTO email_otps
        (registration_id, device_id, email, code, verify_token_hash, purpose, dispatch_status, expires_at)
      VALUES (${input.registrationId}, ${input.deviceId}, ${input.email},
        ${hashEmailOtp(otpCode, { ...input, verifyTokenHash }, config.security.hotspotCredentialEncryptionKey)},
        ${verifyTokenHash}, ${input.purpose}, 'pending', ${expiresAt})
    `);
    return { otpCode, verificationToken, expiresAt };
  };
  return transaction ? replace(transaction) : withTransaction(replace);
}

async function prepareEmailRegistration(input: RegistrationInput): Promise<RegistrationPlan> {
  return withTransaction(async (tx) => {
    await tx.query(sql`SET LOCAL lock_timeout = '3s'`);
    await tx.query(sql`SET LOCAL statement_timeout = '5s'`);
    // Identity -> target -> ascending registration IDs -> rows. Never hold these locks during SMTP.
    await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext('guest-portal:email-identity'), hashtext(${input.email}))`);
    await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext('guest-portal:email-device'), hashtext(${input.clientMac}))`);
    const related = await tx.query(sql`
      SELECT r.id FROM public.registrations r
      WHERE (r.email=${input.email} AND r.registration_method='email')
         OR EXISTS (SELECT 1 FROM public.registration_devices d
                    WHERE d.registration_id=r.id AND d.client_mac=${input.clientMac})
      ORDER BY r.id
    `);
    for (const row of related.rows) {
      const registrationId = Number(row.id);
      if (!Number.isSafeInteger(registrationId) || registrationId < 1) throw new Error("Invalid registration ID");
      await tx.query(sql`SELECT pg_advisory_xact_lock(${registrationId}::bigint)`);
    }
    // Re-read all decisions after acquiring the locks shared with verification and activation.
    const active = await tx.query(sql`
      SELECT r.id AS registration_id, d.id AS device_id, h.ends_at
      FROM public.registration_devices d
      JOIN public.registrations r ON r.id=d.registration_id
      JOIN public.hotspot_logins h ON h.registration_id=r.id AND h.device_id=d.id
      WHERE d.client_mac=${input.clientMac} AND d.status='active' AND r.status='verified'
        AND h.active=true AND h.ends_at>clock_timestamp()
      ORDER BY h.ends_at DESC LIMIT 1
    `);
    if (active.rows[0]) {
      const row = active.rows[0];
      throw new RegistrationError(409, t("msg.active_guest_wi_fi_access_already"), {
        registrationId: Number(row.registration_id), deviceId: Number(row.device_id),
        endsAt: new Date(String(row.ends_at)).toISOString()
      });
    }
    const pendingRows = await tx.query(sql`
      SELECT r.id AS registration_id, d.id AS device_id, o.email, d.request_type
      FROM public.registration_devices d
      JOIN public.registrations r ON r.id=d.registration_id
      JOIN public.email_otps o ON o.registration_id=r.id AND o.device_id=d.id
      WHERE d.client_mac=${input.clientMac} AND d.status='pending'
        AND r.registration_method='email' AND r.status IN ('pending','verified')
        AND r.access_revoked_at IS NULL
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND o.consumed=false AND o.expires_at>clock_timestamp()
      ORDER BY o.created_at DESC, o.id DESC
    `);
    const replacedPending: RegistrationPlan["replacedPending"] = [];
    for (const row of pendingRows.rows) {
      if (row.email === input.email) continue;
      const oldDeviceId = Number(row.device_id);
      await tx.query(sql`
        UPDATE public.email_otps SET consumed=true, consumed_at=clock_timestamp(),
          verify_token_hash=NULL, expires_at=to_timestamp(0)
        WHERE device_id=${oldDeviceId}
      `);
      const cancelled = await tx.query(sql`
        UPDATE public.registration_devices SET status='cancelled', updated_at=clock_timestamp()
        WHERE id=${oldDeviceId} AND status='pending'
        RETURNING id
      `);
      if (cancelled.rows.length === 1) {
        replacedPending.push({ registrationId: Number(row.registration_id), deviceId: oldDeviceId });
      }
    }
    const accessRows = await tx.query(sql`
      SELECT r.id, r.access_duration_hours, h.ends_at
      FROM public.registrations r
      JOIN public.hotspot_logins h ON h.registration_id=r.id
      WHERE r.email=${input.email} AND r.registration_method='email' AND r.status='verified'
        AND r.access_revoked_at IS NULL
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND h.active=true AND h.ends_at>clock_timestamp()
      ORDER BY h.ends_at DESC, r.id DESC LIMIT 1
      FOR UPDATE OF r
    `);
    const access = accessRows.rows[0];
    let registrationId: number;
    let deviceId: number;
    let accessDurationHours: number;
    let requestType: "initial" | "additional" = "initial";
    let event = "guest_registration_created";
    let activeDeviceCount: number | undefined;
    let remainingDeviceSlots: number | null | undefined;
    let endsAt: Date | undefined;
    if (access) {
      registrationId = Number(access.id);
      accessDurationHours = Number(access.access_duration_hours);
      endsAt = new Date(String(access.ends_at));
      requestType = "additional";
      event = "guest_additional_device_requested";
      const counts = await tx.query(sql`
        SELECT count(*)::integer AS count FROM public.registration_devices
        WHERE registration_id=${registrationId} AND status='active'
      `);
      const count = Number(counts.rows[0]?.count ?? 0);
      if (config.access.maxDevicesPerAccess > 0 && count >= config.access.maxDevicesPerAccess) {
        throw new RegistrationError(409, t("msg.maximum_number_additional_devices_guest_wi"));
      }
      const limit = assertDeviceLimit(config.access.maxDevicesPerAccess, count);
      activeDeviceCount = limit.activeDeviceCount;
      remainingDeviceSlots = limit.remainingDeviceSlots;
    } else {
      const pending = pendingRows.rows.find(row => row.email === input.email && row.request_type === "initial");
      if (pending) {
        registrationId = Number(pending.registration_id);
        const currentRows = await tx.query(sql`
          SELECT id, is_holiday_guest, holiday_requested_at, access_duration_hours FROM public.registrations
          WHERE id=${registrationId} AND email=${input.email} AND registration_method='email'
            AND status IN ('pending','verified') AND access_revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at>clock_timestamp())
          FOR UPDATE
        `);
        const current = currentRows.rows[0];
        if (!current) throw new RegistrationError(409, t("msg.registration_no_longer_active"));
        // A 30-day request counts as holiday guest here: the type cannot change on resend.
        const currentHoliday = current.is_holiday_guest === true || current.holiday_requested_at != null;
        if (currentHoliday !== input.requestedHolidayGuest) {
          const guestType = currentHoliday ? t("msg.holiday_guest") : t("msg.standard_guest");
          throw new RegistrationError(409, t("msg.access_type_has_already_been_set", { guestType }));
        }
        accessDurationHours = Number(current.access_duration_hours);
        await tx.query(sql`
          UPDATE public.registrations SET phone=${input.phone}, full_name=${input.fullName},
            updated_at=clock_timestamp() WHERE id=${registrationId}
        `);
        event = "guest_otp_resent";
      } else {
        const open = await tx.query(sql`
          SELECT DISTINCT r.id AS registration_id, d.id AS device_id FROM public.registrations r
          JOIN public.registration_devices d ON d.registration_id=r.id
          JOIN public.email_otps o ON o.registration_id=r.id AND o.device_id=d.id
          WHERE r.email=${input.email} AND r.registration_method='email' AND r.status='pending'
            AND r.access_revoked_at IS NULL
            AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
            AND d.request_type='initial' AND d.status='pending'
            AND o.consumed=false AND o.expires_at>clock_timestamp()
        `);
        // A newer request replaces the open code of another device instead of locking the address for the
        // OTP lifetime (audit F4); the older code stops working.
        for (const row of open.rows) {
          const oldDeviceId = Number(row.device_id);
          await tx.query(sql`
            UPDATE public.email_otps SET consumed=true, consumed_at=clock_timestamp(),
              verify_token_hash=NULL, expires_at=to_timestamp(0)
            WHERE device_id=${oldDeviceId}
          `);
          const cancelled = await tx.query(sql`
            UPDATE public.registration_devices SET status='cancelled', updated_at=clock_timestamp()
            WHERE id=${oldDeviceId} AND status='pending'
            RETURNING id
          `);
          if (cancelled.rows.length === 1) {
            replacedPending.push({ registrationId: Number(row.registration_id), deviceId: oldDeviceId });
          }
        }
        // Self-service always starts with 24 hours. 30 days are only a request that an
        // administrator approves later (holiday_requested_at).
        accessDurationHours = 24;
        const created = await tx.query(sql`
          INSERT INTO public.registrations
            (email,phone,full_name,client_mac,registration_method,locale,status,is_holiday_guest,access_duration_hours,
             holiday_requested_at)
          VALUES (${input.email},${input.phone},${input.fullName},${input.clientMac},'email',
            ${config.locale},'pending',false,${accessDurationHours},
            CASE WHEN ${input.requestedHolidayGuest} THEN clock_timestamp() END)
          RETURNING id
        `);
        registrationId = Number(created.rows[0]?.id);
        if (!Number.isSafeInteger(registrationId) || registrationId < 1) throw new Error("Registration creation failed");
        await tx.query(sql`SELECT pg_advisory_xact_lock(${registrationId}::bigint)`);
      }
    }
    const deviceRows = await tx.query(sql`
      INSERT INTO public.registration_devices
        (registration_id,client_mac,status,request_type,requested_at,last_ip)
      VALUES (${registrationId},${input.clientMac},'pending',${requestType},clock_timestamp(),${input.clientIp})
      ON CONFLICT (registration_id,client_mac) DO UPDATE SET
        status='pending', request_type=EXCLUDED.request_type,
        requested_at=EXCLUDED.requested_at,last_ip=EXCLUDED.last_ip,updated_at=clock_timestamp()
      WHERE public.registration_devices.status<>'active'
      RETURNING id
    `);
    deviceId = Number(deviceRows.rows[0]?.id);
    if (!Number.isSafeInteger(deviceId) || deviceId < 1) {
      throw new RegistrationError(409, t("msg.active_guest_wi_fi_access_already"));
    }
    const otp = await createOtpForDevice({ registrationId, deviceId, email: input.email,
      purpose: requestType === "additional" ? "additional_device" : "initial_registration" }, tx);
    return { registrationId, deviceId, requestType, event, activeDeviceCount, remainingDeviceSlots, endsAt, replacedPending,
      mail: { to: input.email, ...otp, accessDurationHours, requestType,
        activeDeviceCount, remainingDeviceSlots, accessEndsAt: endsAt } };
  });
}

async function sendOtpEmail(input: SendOtpEmailInput): Promise<EmailDispatchResult> {
  const otp = (await pool.query<{ id: number }>(
    `SELECT id FROM email_otps
     WHERE verify_token_hash = $1 AND email = $2 AND dispatch_status = 'pending'
       AND consumed = false AND expires_at > $3 LIMIT 1`,
    [sha256(input.verificationToken), input.to, new Date()]
  )).rows[0];
  if (!otp) throw new Error(t("msg.code_request_no_longer_active"));
  const result = await dispatchOtpEmail(input);
  const rejected = result.status === "rejected";
  const updated = await pool.query(
    `UPDATE email_otps SET dispatch_status = $2, accepted_at = $3,
       consumed = CASE WHEN $4::boolean THEN true ELSE consumed END,
       consumed_at = CASE WHEN $4::boolean THEN $5::timestamptz ELSE consumed_at END,
       verify_token_hash = CASE WHEN $4::boolean THEN NULL ELSE verify_token_hash END,
       expires_at = CASE WHEN $4::boolean THEN $6::timestamptz ELSE expires_at END
     WHERE id = $1 AND dispatch_status = 'pending' AND consumed = false RETURNING id`,
    [otp.id, result.status, result.acceptedAt, rejected, new Date(), new Date(0)]
  );
  // A newer request may have consumed this code while the mail was in flight: do not report success.
  if (updated.rows.length !== 1) throw new RegistrationError(409, t("msg.code_request_no_longer_active"));
  if (rejected) throw new Error(t("msg.sending_e_mail_was_rejected"));
  return result;
}

function emailDispatchMessage(result: EmailDispatchResult): string {
  return result.status === "accepted"
    ? t("msg.confirmation_e_mail_has_been_accepted")
    : t("msg.delivery_status_unclear_if_e_mail");
}

export async function registerRoutes(app: FastifyInstance) {
  const authorizeTargetDevice = createSmsDeviceAuthorization({
    guestNetworkCidr: config.qr.guestNetworkCidr, mikrotikClient: new MikroTikClient(config.mikrotik)
  });
  app.post<{ Body: RegisterBody }>("/register", async (request, reply) => {
    const body: unknown = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        ["email", "phone", "fullName", "clientMac"].some(key =>
          key in body && typeof (body as Record<string, unknown>)[key] !== "string") ||
        ("isHolidayGuest" in body && typeof (body as Record<string, unknown>).isHolidayGuest !== "boolean")) {
      return reply.status(400).send({ status: "error", message: t("msg.invalid_registration_data_check_your_input") });
    }
    const email = normalizeEmail(request.body?.email);
    const phone = request.body?.phone?.trim() || null;
    const fullName = request.body?.fullName?.trim() || null;
    const clientMac = normalizeMac(request.body?.clientMac);
    const clientIp = getClientIp(request);
    if (Object.values(body as Record<string, unknown>).some(value =>
          typeof value === "string" && /[\u0000-\u001f\u007f]/.test(value)) ||
        (email !== null && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) ||
        (phone !== null && phone.length > 64) || (fullName !== null && fullName.length > 200)) {
      return reply.status(400).send({ status: "error", message: t("msg.invalid_format_registration_data_too_long") });
    }
    if (!email) return reply.status(400).send({ status: "error", message: t("msg.e_mail_address_required") });
    if (!clientMac) return reply.status(400).send({ status: "error", message: t("msg.open_guest_portal_directly_in_guest") });
    try {
      await authorizeTargetDevice({ clientMac, clientIp });
    } catch (error) {
      const rejected = error instanceof SmsDeviceAuthorizationError && error.reason === "device_not_authorized";
      request.log[rejected ? "warn" : "error"]({
        event: rejected ? "guest_email_device_rejected" : "guest_email_device_check_failed",
        reason: rejected ? "device_not_authorized" : "device_check_unavailable"
      }, "Email target device authorization failed");
      return reply.status(rejected ? 403 : 503).send({ status: "error", message: rejected
        ? t("msg.open_guest_portal_directly_in_guest")
        : t("msg.device_check_temporarily_unavailable_try_again") });
    }
    try {
      const budget = await reserveOtpBudgets(pool, sendBudgets(config.security.hotspotCredentialEncryptionKey, email, clientMac, config.emailSend));
      if (!budget.allowed) return reply.header("Retry-After", String(budget.retryAfter)).status(429).send({
        status: "error", message: t("msg.too_many_code_requests_wait_before")
      });
    } catch {
      request.log.error({ event: "guest_otp_send_budget_failed", reason: "budget_unavailable" }, "OTP send budget unavailable");
      return reply.status(503).send({ status: "error", message: t("msg.requesting_code_temporarily_unavailable_try_again") });
    }
    let plan: RegistrationPlan;
    try {
      plan = await prepareEmailRegistration({ email, phone, fullName, clientMac, clientIp,
        requestedHolidayGuest: request.body.isHolidayGuest === true });
    } catch (error) {
      if (error instanceof RegistrationError) {
        return reply.status(error.statusCode).send({
          status: "error",
          message: t("msg.code_request_could_not_completed_check")
        });
      }
      request.log.error({ event: "guest_registration_transaction_failed", reason: "transaction_failed" }, "Email registration transaction failed");
      return reply.status(503).send({ status: "error", message: t("msg.registration_data_could_temporarily_not_saved") });
    }
    // The transaction has committed. No database transaction or advisory lock is held during SMTP.
    for (const previous of plan.replacedPending) {
      try {
        request.log.info({ event: "guest_registration_pending_replaced",
          previousRegistrationId: previous.registrationId, previousDeviceId: previous.deviceId,
          registrationId: plan.registrationId, deviceId: plan.deviceId,
          requestType: plan.requestType, registrationMethod: "email", reason: "contact_changed",
          phase: "registration_committed", outcome: "succeeded"
        }, "Pending guest registration replaced");
      } catch { /* Logging must not change registration or dispatch outcomes. */ }
    }
    let delivery: EmailDispatchResult;
    try {
      delivery = await sendOtpEmail(plan.mail);
    } catch (error) {
      if (error instanceof RegistrationError) {
        request.log.warn({ event: "guest_registration_email_superseded", registrationId: plan.registrationId,
          deviceId: plan.deviceId, reason: "code_superseded" }, "Guest registration code was superseded during dispatch");
        return reply.status(error.statusCode).send({ status: "error", message: t("msg.code_request_could_not_completed_check") });
      }
      request.log.error({ event: "guest_registration_email_failed", registrationId: plan.registrationId,
        deviceId: plan.deviceId, reason: "email_dispatch_failed" }, "Guest registration email could not be sent");
      return reply.status(502).send({ status: "error", message: t("msg.confirmation_e_mail_could_not_sent") });
    }
    request.log[delivery.status === "accepted" ? "info" : "warn"]({
      event: plan.event, registrationId: plan.registrationId, deviceId: plan.deviceId,
      requestType: plan.requestType, registrationMethod: "email",
      delivery: delivery.status === "accepted" ? "accepted" : "uncertain",
      phase: "verification_requested"
    }, "Guest email verification requested");
    return reply.status(delivery.status === "accepted" ? 201 : 202).send({
      status: "ok", delivery: delivery.status === "accepted" ? "accepted" : "uncertain",
      message: emailDispatchMessage(delivery), registrationId: plan.registrationId, deviceId: plan.deviceId,
      otpExpiresAt: plan.mail.expiresAt.toISOString()
    });
  });
}
