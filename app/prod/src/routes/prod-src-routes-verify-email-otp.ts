import { PublicHttpError } from "../lib/prod-src-lib-http-errors.js";
import type { FastifyInstance } from "fastify";
import { MikroTikClient } from "../lib/prod-src-lib-mikrotik-client.js";
import { createSmsDeviceAuthorization, SmsDeviceAuthorizationError } from "../lib/prod-src-lib-sms-device-authorization.js";
import { config } from "../prod-src-config.js";
import { normalizeEmailOtp, verifyEmailOtp } from "../lib/prod-src-lib-email-otp-crypto.js";
import { pool, withTransaction } from "../db/prod-src-db-index.js";
import {
  reserveOtpBudgets,
  verificationBudgets
} from "../lib/prod-src-lib-otp-security-budget.js";
import {
  getClientIp,
  normalizeEmail,
  normalizeMac
} from "../lib/prod-src-lib-guest-access.js";
import {
  activateAndLoginHotspotAccess
} from "./prod-src-routes-activate-hotspot-access.js";
import { t } from "../lib/prod-src-lib-i18n.js";

type VerifyEmailOtpBody = {
  registrationId?: number;
  deviceId?: number;
  email?: string;
  code?: string;
  clientMac?: string;
};

class VerificationError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "VerificationError";
    this.statusCode = statusCode;
  }
}

export async function verifyEmailOtpRoutes(app: FastifyInstance) {
  const authorizeTargetDevice = createSmsDeviceAuthorization({
    guestNetworkCidr: config.qr.guestNetworkCidr,
    mikrotikClient: new MikroTikClient(config.mikrotik)
  });
  app.post<{ Body: VerifyEmailOtpBody }>(
    "/verify-email-otp",
    async (request, reply) => {
      const registrationId = request.body?.registrationId;
      const deviceId = request.body?.deviceId;
      const email = typeof request.body?.email === "string" && request.body.email.length <= 320
        ? normalizeEmail(request.body.email) : null;
      const code = normalizeEmailOtp(request.body?.code, config.otp.length);
      const clientMac = typeof request.body?.clientMac === "string"
        ? normalizeMac(request.body.clientMac) : null;
      const clientIp = getClientIp(request);

      if (
        !registrationId ||
        !Number.isSafeInteger(registrationId) ||
        registrationId < 1 ||
        !deviceId ||
        !Number.isSafeInteger(deviceId) ||
        deviceId < 1 ||
        !email ||
        !code ||
        !clientMac
      ) {
        return reply.status(400).send({
          status: "error",
          message:
            t("msg.registration_device_e_mail_address_confirmation")
        });
      }

      try {
        await authorizeTargetDevice({ clientMac, clientIp });
      } catch (error) {
        const rejected = error instanceof SmsDeviceAuthorizationError && error.reason === "device_not_authorized";
        request.log.warn({ event: "guest_email_otp_device_rejected",
          reason: rejected ? "device_not_authorized" : "device_check_unavailable" }, "Email OTP device authorization failed");
        return reply.status(rejected ? 403 : 503).send({
          status: "error", reason: rejected ? "device_not_authorized" : "temporarily_unavailable",
          message: rejected ? t("msg.open_guest_portal_directly_in_guest_3")
            : t("msg.device_check_temporarily_unavailable_try_again")
        });
      }

      let verifiedRequest: {
        registrationId: number;
        deviceId: number;
        requestType: "initial" | "additional";
      };

      try {
          let budgetOtpId: number;
          try {
            const candidates = await pool.query<{ id: number }>(`
              SELECT o.id FROM public.email_otps o
              JOIN public.registration_devices d
                ON d.id = o.device_id AND d.registration_id = o.registration_id
              JOIN public.registrations r ON r.id = o.registration_id
              WHERE o.registration_id = $1 AND o.device_id = $2 AND o.email = $3
                AND d.client_mac = $4 AND o.consumed = false
                AND o.expires_at > clock_timestamp()
                AND o.dispatch_status IN ('accepted','outcome_unknown')
                AND r.registration_method = 'email' AND r.status IN ('pending','verified')
                AND r.access_revoked_at IS NULL
                AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
                AND d.status IN ('pending','verified')
                AND o.purpose = CASE WHEN d.request_type='additional'
                  THEN 'additional_device' ELSE 'initial_registration' END
              ORDER BY o.id DESC LIMIT 1
            `, [registrationId, deviceId, email, clientMac]);
            const candidate = candidates.rows[0];
            if (!candidate) {
              throw new VerificationError(
                t("msg.confirmation_code_invalid_has_already_been")
              );
            }
            budgetOtpId = candidate.id;
            const budget = await reserveOtpBudgets(pool, verificationBudgets(
              config.security.hotspotCredentialEncryptionKey, email, clientMac, budgetOtpId
            ));
            if (!budget.allowed) {
              return reply.header("Retry-After", String(budget.retryAfter)).status(429).send({
                status: "error",
                message: t("msg.too_many_confirmation_attempts_wait_before")
              });
            }
          } catch (error) {
            if (error instanceof VerificationError) throw error;
            request.log.error({ event: "guest_otp_budget_failed", reason: "budget_unavailable" },
              "OTP verification budget unavailable");
            throw new VerificationError(
              t("msg.confirmation_temporarily_unavailable_try_again_later"), 503
            );
          }

        verifiedRequest = await withTransaction(async (tx) => {
          await tx.query("SET LOCAL lock_timeout = '3s'");
          await tx.query("SET LOCAL statement_timeout = '5s'");
          await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [registrationId]);
          await tx.query(`
            SELECT r.id FROM public.registrations r
            JOIN public.registration_devices d ON d.registration_id=r.id
            WHERE r.id=$1 AND d.id=$2
            FOR UPDATE OF r,d
          `, [registrationId, deviceId]);
          const now = new Date();

          const initialOtp = (await tx.query<{ otpId: number; registrationId: number }>(
            `SELECT id AS "otpId", registration_id AS "registrationId" FROM email_otps
             WHERE id = $1 AND registration_id = $2 AND device_id = $3 AND email = $4
               AND consumed = false AND expires_at > $5
             LIMIT 1`,
            [budgetOtpId, registrationId, deviceId, email, now]
          )).rows[0];

          if (!initialOtp) {
            throw new VerificationError(
              t("msg.confirmation_code_invalid_has_already_been")
            );
          }

          const otp = (await tx.query<{
            otpId: number; registrationId: number; deviceId: number | null; email: string;
            codeHash: string; purpose: string; verifyTokenHash: string | null;
            registrationStatus: string; deviceStatus: string; deviceMac: string; requestType: string;
          }>(
            `SELECT o.id AS "otpId", o.registration_id AS "registrationId", o.device_id AS "deviceId",
                    o.email, o.code AS "codeHash", o.purpose, o.verify_token_hash AS "verifyTokenHash",
                    r.status AS "registrationStatus", d.status AS "deviceStatus",
                    d.client_mac AS "deviceMac", d.request_type AS "requestType"
             FROM email_otps o
             JOIN registrations r ON o.registration_id = r.id
             JOIN registration_devices d ON o.device_id = d.id AND d.registration_id = r.id
             WHERE o.id = $1 AND o.registration_id = $2 AND o.device_id = $3 AND o.email = $4
               AND o.consumed = false
               AND o.dispatch_status IN ('accepted','outcome_unknown')
               AND r.registration_method = 'email'
               AND r.access_revoked_at IS NULL
               AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
               AND o.expires_at > $5
             LIMIT 1`,
            [initialOtp.otpId, registrationId, deviceId, email, now]
          )).rows[0];

          if (!otp) {
            throw new VerificationError(
              t("msg.confirmation_code_invalid_has_already_been")
            );
          }

          if (otp.deviceId !== deviceId) {
            throw new VerificationError(
              t("msg.confirmation_code_does_not_belong_device")
            );
          }

          const purpose = otp.purpose;
          if (
            !otp.verifyTokenHash ||
            (purpose !== "initial_registration" && purpose !== "additional_device") ||
            purpose !== (otp.requestType === "additional" ? "additional_device" : "initial_registration") ||
            !/^[a-f0-9]{64}$/.test(otp.verifyTokenHash) ||
            !verifyEmailOtp(code, otp.codeHash, {
              registrationId: otp.registrationId,
              deviceId,
              email: otp.email,
              purpose,
              verifyTokenHash: otp.verifyTokenHash
            }, config.security.hotspotCredentialEncryptionKey)
          ) {
            throw new VerificationError(
              t("msg.confirmation_code_invalid_must_requested_again")
            );
          }

          if (otp.deviceMac !== clientMac) {
            throw new VerificationError(
              t("msg.confirmation_code_does_not_belong_device")
            );
          }

          if (
            otp.deviceStatus !== "pending" &&
            otp.deviceStatus !== "verified"
          ) {
            throw new VerificationError(
              t("msg.device_request_no_longer_active")
            );
          }

          if (
            otp.registrationStatus !== "pending" &&
            otp.registrationStatus !== "verified"
          ) {
            throw new VerificationError(
              t("msg.registration_no_longer_active")
            );
          }

          const requestType = otp.requestType === "additional"
            ? "additional"
            : "initial";

          await tx.query(
            "UPDATE email_otps SET consumed = true, consumed_at = $2 WHERE id = $1 AND consumed = false",
            [otp.otpId, now]
          );

          await tx.query(
            `UPDATE registration_devices SET status = 'verified', verified_at = $2, last_ip = $3, updated_at = $2
             WHERE id = $1`,
            [deviceId, now, clientIp]
          );

          if (otp.registrationStatus === "pending") {
            await tx.query(
              "UPDATE registrations SET status = 'verified', verified_at = $2, updated_at = $2 WHERE id = $1",
              [registrationId, now]
            );
          }

          return {
            registrationId,
            deviceId,
            requestType
          };
        });
      } catch (error) {
        const statusCode = error instanceof VerificationError
          ? error.statusCode
          : 500;

        if (statusCode === 500) {
          request.log.error(
            {
              event: "guest_otp_verification_failed",
              registrationId,
              deviceId,
              reason: "verification_failed"
            },
            "Guest OTP verification failed"
          );
        }

        return reply.status(statusCode).send({
          status: "error",
          reason: error instanceof VerificationError ? "verification_rejected" : "temporarily_unavailable",
          message: error instanceof VerificationError
            ? error.message
            : t("msg.confirmation_code_could_not_checked")
        });
      }

      request.log.info(
        {
          event: "guest_email_verified",
          registrationId: verifiedRequest.registrationId,
          deviceId: verifiedRequest.deviceId,
          clientMac,
          clientIp,
          verificationMethod: "otp",
          requestType: verifiedRequest.requestType
        },
        "Guest email verified by OTP"
      );

      try {
        const connection = await activateAndLoginHotspotAccess(
          verifiedRequest.registrationId,
          request.log,
          verifiedRequest.deviceId
        );

        return reply.status(200).send({
          status: "ok",
          message: t("msg.e_mail_address_confirmed_wi_fi"),
          registrationId: verifiedRequest.registrationId,
          deviceId: verifiedRequest.deviceId,
          requestType: verifiedRequest.requestType,
          registrationStatus: "verified",
          connection
        });
      } catch (error) {
        const message = error instanceof Error
          ? error.message
          : t("msg.wi_fi_access_could_not_activated_3");

        const limitReached =
          error instanceof PublicHttpError && error.reason === "device_limit_reached";

        request.log.error(
          {
            event: "guest_access_activation_failed",
            registrationId: verifiedRequest.registrationId,
            deviceId: verifiedRequest.deviceId,
            clientMac,
            clientIp,
            requestType: verifiedRequest.requestType,
            reason: "activation_failed"
          },
          "Guest access activation failed after OTP verification"
        );

        return reply.status(limitReached ? 409 : 502).send({
          status: "error",
          reason: limitReached ? "device_limit_reached" : "activation_failed",
          retryable: !limitReached,
          registrationStatus: "verified",
          message: limitReached
            ? message
            : t("msg.e_mail_address_has_been_confirmed", { guestWifiSsid: config.guestWifiSsid })
        });
      }
    }
  );
}