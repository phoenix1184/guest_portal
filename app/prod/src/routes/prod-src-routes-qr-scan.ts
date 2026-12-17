import type { FastifyInstance } from "fastify";

import { config } from "../prod-src-config.js";
import {
  QrTokenUnavailableError,
  reserveQrAccessToken
} from "../lib/prod-src-lib-qr-token-service.js";
import { currentLanguage, t } from "../lib/prod-src-lib-i18n.js";

const qrTokenPattern = /^[A-Za-z0-9_-]{43}$/;

function setQrPageHeaders(
  reply: {
    header(name: string, value: string): unknown;
  }
): void {
  reply.header(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private"
  );
  reply.header("Pragma", "no-cache");
  reply.header("Expires", "0");
  reply.header("Referrer-Policy", "strict-origin");
  reply.header(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      "style-src 'self'",
      "img-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join("; ")
  );
  reply.header("X-Content-Type-Options", "nosniff");
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => {
      switch (character) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        case "'":
          return "&#39;";
        default:
          return character;
      }
    }
  );
}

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
  <meta name="referrer" content="strict-origin">
  <title>${title}</title>
  <link rel="icon" href="/branding/favicon">
  <link rel="stylesheet" href="/portal.css?v=2">
</head>
<body class="portal-document portal-qr">
  <main>
    <p class="wordmark">${t("html.guest_wi_fi")}</p>

    <section class="card ${pageClass}">
      ${body}
    </section>
  </main>
</body>
</html>`;
}

function invalidQrPage(): string {
  const guestWifiSsid = escapeHtml(config.guestWifiSsid);

  return htmlPage(
    t("msg.qr_access_not_available"),
    `
      <div class="icon">!</div>

      <h1>${t("html.qr_access_not_available")}</h1>

      <p>
        ${t("html.access_code_not_available_contact_host")}
      </p>

      <p class="footnote">
        ${t("html.if_needed_connect_again")}
        <strong>${guestWifiSsid}</strong>.
      </p>
    `,
    "error"
  );
}

function pairingCodePage(pairingCode: string): string {
  const guestWifiSsid = escapeHtml(config.guestWifiSsid);

  return htmlPage(
    t("msg.preparing_guest_wi_fi"),
    `
      <div class="icon">✓</div>

      <h1>${t("html.preparing_guest_wi_fi")}</h1>

      <p>
        ${t("html.remember_code_you_will_need_it")}
      </p>

      <div
        class="pairing-code"
        aria-label="Pairing-Code ${pairingCode}"
      >${pairingCode}</div>

      <ol class="steps">
        <li>${t("html.connect_target_device")} <strong>${guestWifiSsid}</strong>.</li>
        <li>${t("html.open_guest_portal_on_target_device")}</li>
        <li>${t("html.enter_code_on_target_device_scanning")}</li>
      </ol>

      <div class="notice">
        <strong>${t("html.important")}</strong><br>
        ${t("html.first_redemption_must_take_place_within", { pairingTtlMinutes: config.qr.pairingTtlMinutes })}
      </div>

      <p class="footnote">
        ${t("html.code_alone_does_not_activate_any")}
      </p>
    `,
    "success"
  );
}

export async function qrScanRoutes(app: FastifyInstance) {
  // GET and its automatic HEAD variant never reserve or consume a token.
  app.get<{ Params: { token?: string } }>("/qr/:token", async (request, reply) => {
    setQrPageHeaders(reply);
    if (!config.qr.enabled) return reply.status(503).type("text/html").send(invalidQrPage());
    const raw = request.params?.token;
    if (typeof raw !== "string" || !qrTokenPattern.test(raw)) {
      return reply.status(404).type("text/html").send(invalidQrPage());
    }
    const action = escapeHtml(`/qr/${encodeURIComponent(raw)}/reserve`);
    return reply.type("text/html").send(htmlPage(t("html.prepare_qr_pairing"), `
      <div class="icon">✓</div>
      <h1>${t("html.prepare_qr_pairing")}</h1>
      <p>${t("html.opening_link_does_not_reserve_any")}</p>
      <form method="post" action="${action}" enctype="text/plain">
        <button class="button" type="submit">${t("html.request_pairing_code")}</button>
      </form>
      <p class="footnote">${t("html.scanning_device_does_not_need_be")}</p>
    `));
  });

  app.post<{ Params: { token?: string } }>(
    "/qr/:token/reserve",
    async (request, reply) => {
      setQrPageHeaders(reply);
      if (!config.qr.enabled) return reply.status(503).type("text/html").send(invalidQrPage());

      const token = request.params.token?.trim();

      if (!token || !qrTokenPattern.test(token)) {
        return reply
          .status(404)
          .type("text/html")
          .send(invalidQrPage());
      }

      try {
        const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
        if (mediaType !== "text/plain" && mediaType !== "application/json") {
          return reply.status(415).type("text/html").send(invalidQrPage());
        }
        const allowedOrigins = new Set([
          new URL(config.publicBaseUrl).origin, new URL(config.verifyPublicBaseUrl).origin
        ]);
        const originCount = request.raw.rawHeaders.filter((value, index) =>
          index % 2 === 0 && value.toLowerCase() === "origin").length;
        if (originCount !== 1 || typeof request.headers.origin !== "string" ||
            !allowedOrigins.has(request.headers.origin) ||
            request.headers["sec-fetch-site"] !== undefined && request.headers["sec-fetch-site"] !== "same-origin") {
          request.log.warn({ event: "guest_qr_origin_rejected", requestId: request.id,
            originCount, originPresent: typeof request.headers.origin === "string",
            originAllowed: typeof request.headers.origin === "string" && allowedOrigins.has(request.headers.origin),
            fetchSitePresent: request.headers["sec-fetch-site"] !== undefined,
            fetchSiteSameOrigin: request.headers["sec-fetch-site"] === "same-origin"
          }, "QR origin policy rejected request");
          return reply.status(403).type("text/html").send(invalidQrPage());
        }
        const reservation = await reserveQrAccessToken(token);

        return reply
          .status(200)
          .type("text/html")
          .send(pairingCodePage(reservation.pairingCode));
      } catch (error) {
        if (error instanceof QrTokenUnavailableError) {
          return reply
            .status(410)
            .type("text/html")
            .send(invalidQrPage());
        }

        request.log.error(
          {
            event: "guest_qr_token_reservation_failed",
            reason: "reservation_exception",
            requestId: request.id,
            databaseCode: (() => {
              let current: unknown = error;
              for (let depth = 0; depth < 4; depth += 1) {
                if (!current || typeof current !== "object") break;
                const item = current as { code?: unknown; cause?: unknown };
                if (typeof item.code === "string" && /^[0-9A-Z]{5}$/.test(item.code)) return item.code;
                current = item.cause;
              }
              return "unclassified";
            })()
          },
          "QR token reservation failed"
        );

        return reply
          .status(500)
          .type("text/html")
          .send(invalidQrPage());
      }
    }
  );
}