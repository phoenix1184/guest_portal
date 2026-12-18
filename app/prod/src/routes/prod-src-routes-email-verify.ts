import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../prod-src-config.js";
import { pool, withTransaction } from "../db/prod-src-db-index.js";
import { sha256 } from "../lib/prod-src-lib-credential-crypto.js";
import { getClientIp } from "../lib/prod-src-lib-guest-access.js";
import {
  activateAndLoginHotspotAccess
} from "./prod-src-routes-activate-hotspot-access.js";
import { currentLanguage, t } from "../lib/prod-src-lib-i18n.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

type TokenData = {
  tokenHash: string;
  otpId: number;
  registrationId: number;
  deviceId: number;
  registrationStatus: string;
  deviceStatus: string;
  requestType: "initial" | "additional";
  expiresAt: Date;
};

function htmlPage(
  title: string,
  body: string,
  pageClass = ""
): string {
  return `<!doctype html>
<html lang="${currentLanguage()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="cache-control" content="no-store">
  <meta http-equiv="pragma" content="no-cache">
  <meta http-equiv="expires" content="0">
  <title>${title}</title>
  <link rel="icon" href="/branding/favicon">
  <link rel="stylesheet" href="/portal.css?v=2">
</head>
<body class="portal-document portal-email">
  <main>
    <p class="wordmark">${t("html.guest_wi_fi")}</p>

    <section class="card ${pageClass}">
      ${body}
    </section>
  </main>
</body>
</html>`;
}

function errorPage(message: string): string {
  return htmlPage(
    t("msg.link_invalid_expired"),
    `
      <div class="icon">!</div>

      <h1>${t("html.link_invalid_expired")}</h1>

      <p>${escapeHtml(message)}</p>

      <p class="footnote">
        ${t("html.connect")} <strong>${escapeHtml(config.guestWifiSsid)}</strong> ${t("html.start_new_registration_if_needed")}
      </p>
    `,
    "error"
  );
}

function buildConnectUrl(token: string): string {
  const connectUrl = new URL(
    "/email/connect",
    config.verifyPublicBaseUrl.replace(/\/$/, "") + "/"
  );

  connectUrl.searchParams.set("token", token);

  return connectUrl.toString();
}

async function getTokenData(
  token: string
): Promise<TokenData | null> {
  const now = new Date();

  const otp = (await pool.query<{
    otpId: number; registrationId: number; deviceId: number | null; registrationStatus: string;
    deviceStatus: string; requestType: string; expiresAt: Date;
  }>(
    `SELECT o.id AS "otpId", o.registration_id AS "registrationId", o.device_id AS "deviceId",
            r.status AS "registrationStatus", d.status AS "deviceStatus",
            d.request_type AS "requestType", o.expires_at AS "expiresAt"
     FROM email_otps o
     JOIN registrations r ON o.registration_id = r.id
     JOIN registration_devices d ON o.device_id = d.id AND d.registration_id = r.id
     WHERE o.verify_token_hash = $1 AND o.expires_at > $2
       AND o.dispatch_status IN ('accepted','outcome_unknown')
       AND r.registration_method = 'email'
       AND r.access_revoked_at IS NULL
       AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
       AND r.status IN ('pending','verified')
       AND d.status IN ('pending','verified','active')
       AND o.purpose = CASE WHEN d.request_type='additional'
         THEN 'additional_device' ELSE 'initial_registration' END
     LIMIT 1`,
    [sha256(token), now]
  )).rows[0];

  if (!otp || !otp.deviceId) {
    return null;
  }

  return {
    tokenHash: sha256(token),
    otpId: otp.otpId,
    registrationId: otp.registrationId,
    deviceId: otp.deviceId,
    registrationStatus: otp.registrationStatus,
    deviceStatus: otp.deviceStatus,
    requestType: otp.requestType === "additional"
      ? "additional"
      : "initial",
    expiresAt: otp.expiresAt
  };
}

async function verifyDeviceForToken(input: {
  tokenData: TokenData;
  clientIp: string | null;
}): Promise<TokenData> {
  return withTransaction(async (tx) => {
    await tx.query("SET LOCAL lock_timeout = '3s'");
    await tx.query("SET LOCAL statement_timeout = '5s'");

    await tx.query(
      "SELECT pg_advisory_xact_lock($1::bigint)",
      [input.tokenData.registrationId]
    );
    await tx.query(`
      SELECT r.id FROM public.registrations r
      JOIN public.registration_devices d ON d.registration_id=r.id
      WHERE r.id=$1 AND d.id=$2
      FOR UPDATE OF r,d
    `, [input.tokenData.registrationId, input.tokenData.deviceId]);
    const now = new Date();

    const otp = (await tx.query<{
      otpId: number; consumed: boolean; registrationStatus: string; deviceStatus: string; requestType: string;
    }>(
      `SELECT o.id AS "otpId", o.consumed, r.status AS "registrationStatus",
              d.status AS "deviceStatus", d.request_type AS "requestType"
       FROM email_otps o
       JOIN registrations r ON o.registration_id = r.id
       JOIN registration_devices d ON o.device_id = d.id AND d.registration_id = r.id
       WHERE o.id = $1 AND o.verify_token_hash = $2
         AND o.dispatch_status IN ('accepted','outcome_unknown')
         AND o.purpose = CASE WHEN d.request_type='additional'
           THEN 'additional_device' ELSE 'initial_registration' END
         AND r.registration_method = 'email'
         AND r.access_revoked_at IS NULL
         AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
         AND o.registration_id = $3 AND o.device_id = $4 AND o.expires_at > $5
       LIMIT 1`,
      [input.tokenData.otpId, input.tokenData.tokenHash, input.tokenData.registrationId,
        input.tokenData.deviceId, now]
    )).rows[0];

    if (!otp) {
      throw new Error(
        t("msg.confirmation_link_invalid_has_expired")
      );
    }

    if (
      otp.deviceStatus !== "pending" &&
      otp.deviceStatus !== "verified" &&
      otp.deviceStatus !== "active"
    ) {
      throw new Error(
        t("msg.device_request_no_longer_active")
      );
    }

    if (
      otp.registrationStatus !== "pending" &&
      otp.registrationStatus !== "verified"
    ) {
      throw new Error(
        t("msg.related_registration_no_longer_active")
      );
    }

    if (otp.consumed && (otp.registrationStatus !== "verified" ||
        (otp.deviceStatus !== "verified" && otp.deviceStatus !== "active"))) {
      throw new Error(t("msg.device_request_no_longer_active"));
    }

    if (!otp.consumed) {
      await tx.query(
        "UPDATE email_otps SET consumed = true, consumed_at = $2 WHERE id = $1 AND consumed = false",
        [otp.otpId, now]
      );

      await tx.query(
        `UPDATE registration_devices SET status = 'verified', verified_at = $2, updated_at = $2
         WHERE id = $1 AND status = 'pending'`,
        [input.tokenData.deviceId, now]
      );

      if (otp.registrationStatus === "pending") {
        await tx.query(
          "UPDATE registrations SET status = 'verified', verified_at = $2, updated_at = $2 WHERE id = $1",
          [input.tokenData.registrationId, now]
        );
      }
    }

    return {
      ...input.tokenData,
      registrationStatus: "verified",
      deviceStatus:
        otp.deviceStatus === "active"
          ? "active"
          : "verified",
      requestType: otp.requestType === "additional"
        ? "additional"
        : "initial"
    };
  });
}

export async function emailVerifyRoutes(app: FastifyInstance) {
  function logEmailRejection(request: FastifyRequest, reason:
    "email_token_format_invalid" | "email_verification_token_unusable" |
    "email_verification_rejected" | "email_activation_token_unusable" |
    "email_not_verified"): 400 {
    try {
      request.log.debug({
        event: "guest_email_link_rejected",
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        statusCode: 400,
        reason
      }, "Email link rejection diagnostic");
    } catch { /* Diagnostics must not change the response. */ }
    return 400;
  }


  const allowedOrigins = new Set([
    new URL(config.publicBaseUrl).origin, new URL(config.verifyPublicBaseUrl).origin
  ]);
  function registerEmailAction(url: string, handler: (
    request: FastifyRequest<{ Querystring: { token?: string } }>, reply: FastifyReply
  ) => Promise<unknown>): void {
    app.route<{ Querystring: { token?: string } }>({
      method: ["GET", "HEAD", "POST"], url,
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
        reply.header("Pragma", "no-cache");
        reply.header("Expires", "0");
        reply.header("Referrer-Policy", "no-referrer");
        reply.header("Content-Security-Policy", "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        const token = request.query?.token;
        if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
          return reply.status(logEmailRejection(request, "email_token_format_invalid")).type("text/html").send(errorPage(t("msg.link_invalid_has_expired")));
        }
        if (request.method === "HEAD") {
          return reply.type("text/html").send();
        }
        if (request.method === "GET") {
          const activation = url === "/email/connect";
          const title = activation ? t("msg.activate_wi_fi_access") : t("msg.confirm_e_mail_address");
          const action = escapeHtml(`${url}?token=${encodeURIComponent(token)}`);
          return reply.type("text/html").send(htmlPage(title, `
            <h1>${title}</h1>
            <p>${t("html.opening_link_does_not_confirm_activate")}</p>
            <p>${t("html.only_device_which_e_mail_was")}</p>
            <form method="post" action="${action}" enctype="text/plain">
              <button class="button" type="submit">${title}</button>
            </form>`));
        }
        const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
        if (mediaType !== "text/plain" && mediaType !== "application/json") {
          return reply.status(415).type("text/html").send(errorPage(t("msg.request_format_not_supported")));
        }
        const originCount = request.raw.rawHeaders.filter((value, index) =>
          index % 2 === 0 && value.toLowerCase() === "origin").length;
        if (originCount !== 1 || typeof request.headers.origin !== "string" ||
            !allowedOrigins.has(request.headers.origin) ||
            (request.headers["sec-fetch-site"] !== undefined && request.headers["sec-fetch-site"] !== "same-origin")) {
          request.log.warn({ event: "guest_email_link_origin_rejected", reason: "origin_rejected" },
            "Email link action rejected");
          return reply.status(403).type("text/html").send(errorPage(t("msg.open_e_mail_link_again_confirm")));
        }
        try {
          return await handler(request, reply);
        } catch {
          request.log.error({ event: "guest_email_link_failed", reason: "unexpected_failure" },
            "Email link action failed");
          return reply.status(503).type("text/html").send(errorPage(t("msg.request_temporarily_unavailable_try_again_later")));
        }
      }
    });
  }
  registerEmailAction(
    "/email/verify",
    async (request, reply) => {
      const token = request.query?.token?.trim();
      const clientIp = getClientIp(request);

      reply.header(
        "Cache-Control",
        "no-store, no-cache, must-revalidate"
      );
      reply.header("Pragma", "no-cache");

      if (!token) {
        return reply
          .status(400)
          .type("text/html")
          .send(
            errorPage(
              t("msg.confirmation_link_contains_no_token")
            )
          );
      }

      const tokenData = await getTokenData(token);

      if (!tokenData) {
        return reply
          .status(logEmailRejection(request, "email_verification_token_unusable"))
          .type("text/html")
          .send(
            errorPage(
              t("msg.confirmation_link_invalid_has_expired")
            )
          );
      }

      try {
        const verified = await verifyDeviceForToken({
          tokenData,
          clientIp
        });

        app.log.info(
          {
            event: "guest_email_verified",
            registrationId: verified.registrationId,
            deviceId: verified.deviceId,
            clientIp,
            verificationMethod: "email_link",
            requestType: verified.requestType
          },
          "Guest email verified by email link"
        );
      } catch (error) {
        request.log.error(
          {
            event: "guest_email_link_verification_failed",
            registrationId: tokenData.registrationId,
            deviceId: tokenData.deviceId,
            clientIp,
            reason: "verification_failed"
          },
          "Guest email link verification failed"
        );

        return reply
          .status(logEmailRejection(request, "email_verification_rejected"))
          .type("text/html")
          .send(
            errorPage(
              t("msg.confirmation_link_invalid_has_expired_no")
            )
          );
      }

      const connectUrl = buildConnectUrl(token);

      return reply
        .status(200)
        .type("text/html")
        .send(
          htmlPage(
            t("msg.e_mail_address_confirmed"),
            `
              <div class="icon">✓</div>

              <h1>${t("html.e_mail_address_confirmed")}</h1>

              <p>
                ${t("html.e_mail_address_has_been_confirmed")}
              </p>

              <div class="notice">
                <strong>${t("html.important")}</strong><br>
                ${t("html.now_make_sure_device_connected_again")}
                <strong>${escapeHtml(config.guestWifiSsid)}</strong> ${t("html.text")}
              </div>

              <p>
                ${t("html.if_you_are_still_connected")} <strong>${escapeHtml(config.guestWifiSsid)}</strong> ${t("html.you_can_activate_wi_fi_access")}
              </p>

              <form method="post" action="${escapeHtml(connectUrl)}" enctype="text/plain">
                <button class="button" type="submit">${t("html.activate_wi_fi_access")}</button>
              </form>

              <p class="footnote">
                ${t("html.if_you_are_no_longer_connected", { guestWifiSsid: escapeHtml(config.guestWifiSsid) })}
              </p>
            `,
            "success"
          )
        );
    }
  );

  registerEmailAction(
    "/email/connect",
    async (request, reply) => {
      const token = request.query?.token?.trim();
      const clientIp = getClientIp(request);

      reply.header(
        "Cache-Control",
        "no-store, no-cache, must-revalidate"
      );
      reply.header("Pragma", "no-cache");

      if (!token) {
        return reply
          .status(400)
          .type("text/html")
          .send(
            errorPage(
              t("msg.activation_link_contains_no_token")
            )
          );
      }

      const tokenData = await getTokenData(token);

      if (!tokenData) {
        return reply
          .status(logEmailRejection(request, "email_activation_token_unusable"))
          .type("text/html")
          .send(
            errorPage(
              t("msg.activation_link_invalid_has_expired")
            )
          );
      }

      if (
        tokenData.registrationStatus !== "verified" ||
        (
          tokenData.deviceStatus !== "verified" &&
          tokenData.deviceStatus !== "active"
        )
      ) {
        return reply
          .status(logEmailRejection(request, "email_not_verified"))
          .type("text/html")
          .send(
            errorPage(
              t("msg.e_mail_address_has_not_been")
            )
          );
      }

      try {
        await activateAndLoginHotspotAccess(
          tokenData.registrationId,
          request.log,
          tokenData.deviceId
        );

        return reply
          .status(200)
          .type("text/html")
          .send(
            htmlPage(
              t("msg.wi_fi_access_activated"),
              `
                <div class="icon">✓</div>

                <h1>${t("html.wi_fi_access_activated")}</h1>

                <p>
                  ${t("html.guest_wi_fi_access_has_been")}
                </p>

                <div class="notice">
                  <strong>${t("html.next_step")}</strong><br>
                  ${t("html.connect_device_again")}
                  <strong>${escapeHtml(config.guestWifiSsid)}</strong>${t("html.captive_portal_will_then_sign_you")}
                </div>

                <p class="footnote">
                  ${t("html.you_can_also_open_link_via", { guestWifiSsid: escapeHtml(config.guestWifiSsid) })}
                </p>
              `,
              "success"
            )
          );
      } catch (error) {
        // The mail link was opened away from the guest Wi-Fi (e.g. mobile data): the router cannot see the
        // device. The e-mail stays confirmed and the portal activates it once the device is back on the Wi-Fi.
        if (error instanceof Error && error.name === "QrHostValidationError") {
          request.log.info(
            {
              event: "guest_email_link_device_not_on_wifi",
              registrationId: tokenData.registrationId,
              deviceId: tokenData.deviceId,
              clientIp
            },
            "E-mail link opened outside the guest Wi-Fi; activation waits for the device"
          );
          return reply
            .status(200)
            .type("text/html")
            .send(
              htmlPage(
                t("msg.e_mail_address_confirmed"),
                `
                  <div class="icon">✓</div>
                  <h1>${t("html.e_mail_address_confirmed")}</h1>
                  <div class="notice">
                    ${t("html.email_link_not_on_wifi", { guestWifiSsid: escapeHtml(config.guestWifiSsid) })}
                  </div>
                `,
                "success"
              )
            );
        }

        request.log.error(
          {
            event: "guest_email_link_activation_failed",
            registrationId: tokenData.registrationId,
            deviceId: tokenData.deviceId,
            clientIp,
            reason: "activation_failed"
          },
          "Guest access activation failed from email link"
        );

        return reply
          .status(502)
          .type("text/html")
          .send(
            errorPage(
              t("msg.wi_fi_access_could_not_activated_2")
            )
          );
      }
    }
  );
}