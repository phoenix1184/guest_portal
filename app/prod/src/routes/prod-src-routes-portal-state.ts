import type { FastifyInstance } from "fastify";
import { config } from "../prod-src-config.js";
import { pool } from "../db/prod-src-db-index.js";
import {
  findActiveDeviceByMac,
  findVerifiedDeviceByMac,
  findPendingDeviceByMac,
  normalizeMac
} from "../lib/prod-src-lib-guest-access.js";
import {
  activateAndLoginHotspotAccess
} from "./prod-src-routes-activate-hotspot-access.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  createSmsDeviceAuthorization, SmsDeviceAuthorizationError
} from "../lib/prod-src-lib-sms-device-authorization.js";
import { MikroTikClient } from "../lib/prod-src-lib-mikrotik-client.js";
import { t } from "../lib/prod-src-lib-i18n.js";

async function hasExpiredPendingDevice(
  clientMac: string,
  now: Date
): Promise<boolean> {
  const result = await pool.query(
    `SELECT rd.id FROM registration_devices rd
     JOIN email_otps eo ON eo.device_id = rd.id AND eo.expires_at <= $2
     WHERE rd.client_mac = $1 AND rd.status = 'pending'
     ORDER BY eo.expires_at DESC LIMIT 1`,
    [clientMac, now]
  );
  const rows = result.rows;

  return Boolean(rows[0]);
}

/** Shows only the country prefix and the last two digits, e.g. "+41 ••• 78". */
export function maskSmsPhone(phone: string): string {
  return /^\+[1-9]\d{7,14}$/.test(phone) ? `${phone.slice(0, 3)} ••• ${phone.slice(-2)}` : "";
}

// A sent, still usable SMS code for a pending device with this MAC address.
async function findPendingSmsChallengeByMac(clientMac: string, now: Date) {
  const result = await pool.query<{
    challengeId: string; phone: string; codeLength: number; expiresAt: Date;
  }>(
    `SELECT c.id AS "challengeId", c.phone, c.code_length AS "codeLength", c.expires_at AS "expiresAt"
     FROM sms_otp_challenges c
     JOIN registration_devices rd ON c.device_id = rd.id AND c.registration_id = rd.registration_id
     WHERE rd.client_mac = $1 AND rd.status = 'pending' AND c.status = 'pending'
       AND c.dispatch_status IN ('accepted', 'outcome_unknown')
       AND c.expires_at > $2 AND c.attempt_count < c.max_attempts
     ORDER BY c.created_at DESC LIMIT 1`,
    [clientMac, now]
  );
  const rows = result.rows;
  return rows[0] ?? null;
}

export async function portalStateRoutes(app: FastifyInstance) {
  const authorizeDevice = createSmsDeviceAuthorization({
    guestNetworkCidr: config.qr.guestNetworkCidr,
    mikrotikClient: new MikroTikClient(config.mikrotik)
  });

  async function authorizeTarget(request: FastifyRequest, reply: FastifyReply, clientMac: string): Promise<boolean> {
    try {
      await authorizeDevice({ clientMac, clientIp: request.ip?.trim() || null });
      return true;
    } catch (error) {
      const denied = error instanceof SmsDeviceAuthorizationError && error.reason === "device_not_authorized";
      const reason = denied ? "device_not_authorized" : "device_check_unavailable";
      request.log.warn({ event: "guest_portal_device_check_failed", reason }, "Portal target device authorization failed");
      reply.status(denied ? 403 : 503).send({
        status: "error", reason,
        message: denied
          ? t("msg.open_guest_portal_directly_in_guest_2")
          : t("msg.device_check_temporarily_unavailable_try_again")
      });
      return false;
    }
  }

  // Status reads never activate a device or restore a router session.
  app.get<{ Querystring: { mac?: string } }>("/portal-state", async (request, reply) => {
    const clientMac = typeof request.query?.mac === "string" ? normalizeMac(request.query.mac) : null;
    if (!clientMac) return reply.status(400).send({ status: "error", message: t("msg.valid_device_address_required") });
    if (!await authorizeTarget(request, reply, clientMac)) return;
    const now = new Date();
    const activeDevice = await findActiveDeviceByMac(clientMac, now);
    if (activeDevice) return reply.send({
      status: "verified", message: t("msg.approved_wi_fi_access_exists_device"),
      registrationId: activeDevice.registrationId, deviceId: activeDevice.deviceId,
      endsAt: activeDevice.endsAt.toISOString()
    });
    const verifiedDevice = await findVerifiedDeviceByMac(clientMac, now);
    if (verifiedDevice) return reply.send({
      status: "activation_pending", message: t("msg.device_confirmed_can_activated"),
      registrationId: verifiedDevice.registrationId, deviceId: verifiedDevice.deviceId
    });
    const pendingDevice = await findPendingDeviceByMac(clientMac, now);
    if (pendingDevice) return reply.send({
      status: "otp_pending", message: t("msg.confirmation_e_mail_has_already_been"),
      registrationId: pendingDevice.registrationId, deviceId: pendingDevice.deviceId,
      email: pendingDevice.email,
      otpExpiresAt: pendingDevice.otpExpiresAt.toISOString()
    });
    const pendingSms = config.sms.enabled ? await findPendingSmsChallengeByMac(clientMac, now) : null;
    if (pendingSms) return reply.send({
      status: "sms_pending", message: t("msg.sms_code_already_sent_device"),
      challengeId: pendingSms.challengeId, codeLength: pendingSms.codeLength,
      expiresAt: pendingSms.expiresAt.toISOString(), phoneHint: maskSmsPhone(pendingSms.phone)
    });
    if (await hasExpiredPendingDevice(clientMac, now)) return reply.send({
      status: "expired", message: t("msg.previous_confirmation_has_expired_request_new")
    });
    return reply.send({ status: "none", message: t("msg.there_no_registration_device_yet") });
  });

  app.post<{ Body: { clientMac?: unknown } }>(
    "/portal-resume",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
      reply.header("Pragma", "no-cache");
      const clientMac = typeof request.body?.clientMac === "string" ? normalizeMac(request.body.clientMac) : null;

      if (!clientMac) {
        return reply.status(400).send({
          status: "error",
          message:
            t("msg.open_guest_portal_directly_in_guest_3")
        });
      }

      const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        return reply.status(415).send({ status: "error", message: t("msg.json_required") });
      }
      const originCount = request.raw.rawHeaders.filter((value, index) =>
        index % 2 === 0 && value.toLowerCase() === "origin").length;
      if (originCount !== 1 || request.headers.origin !== new URL(config.publicBaseUrl).origin ||
          request.headers["sec-fetch-site"] !== undefined && request.headers["sec-fetch-site"] !== "same-origin") {
        return reply.status(403).send({ status: "error", message: t("msg.invalid_origin_device_activation") });
      }
      if (!await authorizeTarget(request, reply, clientMac)) return;

      const now = new Date();

      const activeDevice = await findActiveDeviceByMac(
        clientMac,
        now
      );

      if (activeDevice) {
        request.log.debug({
          event: "guest_access_resume_details",
          registrationId: activeDevice.registrationId, deviceId: activeDevice.deviceId,
          clientMac, clientIp: request.ip?.trim() || null
        }, "Guest access resume diagnostic details");
        try {
          const connection = await activateAndLoginHotspotAccess(
            activeDevice.registrationId,
            request.log,
            activeDevice.deviceId
          );

          request.log.info(
            {
              event: "guest_access_resumed",
              registrationId: activeDevice.registrationId,
              deviceId: activeDevice.deviceId,
              endsAt: activeDevice.endsAt.toISOString()
            },
            "Guest access resumed"
          );

          return reply.status(200).send({
            status: "verified",
            message: t("msg.wi_fi_access_active"),
            registrationId: activeDevice.registrationId,
            deviceId: activeDevice.deviceId,
            endsAt: activeDevice.endsAt.toISOString(),
            connection
          });
        } catch (error) {
          request.log.error(
            {
              event: "guest_access_resume_failed",
              registrationId: activeDevice.registrationId,
              deviceId: activeDevice.deviceId,
              err: error
            },
            "Guest access resume failed"
          );

          return reply.status(502).send({
            status: "error",
            message:
              t("msg.wi_fi_access_could_not_restored", { guestWifiSsid: config.guestWifiSsid })
          });
        }
      }

      const verifiedDevice = await findVerifiedDeviceByMac(clientMac, now);
      if (verifiedDevice) {
        try {
          const connection = await activateAndLoginHotspotAccess(
            verifiedDevice.registrationId,
            request.log,
            verifiedDevice.deviceId
          );
          return reply.status(200).send({
            status: "verified",
            message: t("msg.confirmed_device_has_been_activated_in"),
            registrationId: verifiedDevice.registrationId,
            deviceId: verifiedDevice.deviceId,
            endsAt: connection.endsAt,
            connection
          });
        } catch {
          request.log.warn({
            event: "guest_verified_device_activation_deferred",
            registrationId: verifiedDevice.registrationId,
            deviceId: verifiedDevice.deviceId,
            reason: "activation_not_completed"
          }, "Confirmed device activation not completed");
          return reply.status(409).send({
            status: "activation_pending",
            message: t("msg.wi_fi_access_not_activated_yet", { guestWifiSsid: config.guestWifiSsid })
          });
        }
      }

      const pendingDevice = await findPendingDeviceByMac(
        clientMac,
        now
      );

      if (pendingDevice) {
        return reply.status(200).send({
          status: "otp_pending",
          message:
            t("msg.confirmation_e_mail_has_already_been"),
          registrationId: pendingDevice.registrationId,
          deviceId: pendingDevice.deviceId,
          email: pendingDevice.email,
          otpExpiresAt: pendingDevice.otpExpiresAt.toISOString()
        });
      }

      const expiredPendingDevice = await hasExpiredPendingDevice(
        clientMac,
        now
      );

      if (expiredPendingDevice) {
        return reply.status(200).send({
          status: "expired",
          message:
            t("msg.previous_confirmation_has_expired_request_new")
        });
      }

      return reply.status(200).send({
        status: "none",
        message:
          t("msg.there_no_registration_device_yet")
      });
    }
  );
}