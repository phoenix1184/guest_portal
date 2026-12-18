import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { browserMessagesPrelude, escapeHtmlAttribute, languageSwitchHtml, registerLanguageHook, runtimeConfigScript, t } from "./admin-prod-src-i18n.js";
import { loadAdminStylesheet } from "./admin-prod-src-stylesheet.js";
import { applyBrandingMarkers, brandingAssetHeaders, hasBrandingAsset, isBrandingAssetName, loadBrandingAsset } from "./admin-prod-src-branding-assets.js";
import { adminDiagnosticCode, adminErrorCategory, adminLogLevel, adminRequestTargets, logAdminFailure, serializeAdminError } from "./admin-prod-src-logging.js";
import { createQueuedRouterReconciliation, type QueuedRouterReconciliation } from "./admin-prod-src-router-reconciliation-live.js";
import { routerReconciliationMarkup, routerReconciliationBrowserScript } from "./admin-prod-src-router-reconciliation-ui.js";
import { registerAccessReactivationRoutes } from "./admin-prod-src-access-reactivation.js";
import { registerAccessExtensionRoutes } from "./admin-prod-src-access-extension.js";
import { holidayApprovalBrowserScript, holidayApprovalPageBody, registerHolidayApprovalRoutes } from "./admin-prod-src-holiday-approval.js";
import { dashboardBrowserScript, dashboardHtml } from "./admin-prod-src-views.js";
import { readApiToken, registerReadApi } from "./admin-prod-src-read-api.js";
import { readFileSync as readIssuerFile } from "node:fs";
import { createHash as issuerHash, timingSafeEqual as issuerEqual } from "node:crypto";
import QRCode from "qrcode";
import { issueQr } from "./admin-prod-src-qr-service.js";
import { registerGuestRoutes } from "./admin-prod-src-guest-routes.js";
import { registerAdminAuthGuard } from "./admin-prod-src-auth-guard.js";
import { registerGodmodeRoutes } from "./admin-prod-src-godmode-routes.js";
import { createGodmodeCredentials } from "./admin-prod-src-godmode-credentials.js";
import Fastify, { LogController } from "fastify";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import { getRequestActor } from "./admin-prod-src-actor.js";
import { config } from "./admin-prod-src-config.js";
import { closeDatabase, pool } from "./admin-prod-src-db.js";
import { assertGuestDatabaseBoundary } from "./admin-prod-src-db-boundary.js";
import { accessResumeBrowserScript, budgetResetBrowserScript, escapeHtml, page, sendBrowserScript } from "./admin-prod-src-html.js";
import type { QrAccessType } from "./admin-prod-src-qr-service.js";
import { APP_VERSION, APP_VERSION_CSS } from "./admin-prod-src-version.js";
import { portalReadiness } from "./admin-prod-src-portal-readiness.js";

let liveRouterReconciliation: QueuedRouterReconciliation | null = null;
let listenerStartLogged = false;
const app = Fastify({
  trustProxy: process.env.ADMIN_TRUSTED_PROXY_CIDRS?.split(",").map(value => value.trim()) ?? false,
  logger: {
    hooks: {
      logMethod(args, method, level) {
        if (level === 30 && args.length === 1 && typeof args[0] === "string" &&
            /^Server listening at https?:\/\//.test(args[0])) {
          if (listenerStartLogged) return;
          method.call(this, { event: "admin_http_listener_started", component: "admin_http",
            phase: "startup", outcome: "succeeded" }, "Admin HTTP listener started");
          listenerStartLogged = true;
          return;
        }
        method.apply(this, args);
      }
    },
    serializers: {
      msg: (_message: unknown) => "Guest portal admin log event",
      err: serializeAdminError,
      error: serializeAdminError
    },
    level: adminLogLevel(),
    base: null,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-authentik-token",
        "res.headers.set-cookie",
        "req.headers.set-cookie",
        "password", "mikrotikPassword", "token", "otpCode", "verificationToken"
      ],
      censor: "[REDACTED]"
    }
  },
  logController: new LogController({ disableRequestLogging: true })
});

// Language of every request (?lang= > cookie > Accept-Language > DEFAULT_LANGUAGE), used by t()
registerLanguageHook(app);

pool.on("error", (error) => {
  logAdminFailure(app.log, "admin_database_pool_error", error, "idle_connection");
});

await app.register(fastifyHelmet, {
  global: true,
  // All browser code is served as files (/admin.js, /admin-holiday.js, /admin-runtime-config.js):
  // no inline script, therefore no nonces.
  enableCSPNonces: false,
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  referrerPolicy: { policy: "no-referrer" },
  xFrameOptions: { action: "deny" }
});

await app.register(fastifyRateLimit, {
  global: false,
  hook: "preHandler",
  max: 10,
  timeWindow: "1 minute",
  keyGenerator: (request) => {
    const actor = getRequestActor(request.headers);
    return actor.subject ? `user:${actor.subject}` : `ip:${request.ip}`;
  }
});

app.addHook("onResponse", async (request, reply) => {
  try {
    const route = request.routeOptions.url ?? "(unmatched)";
    const statusCode = reply.statusCode;
    if (route === "/healthz" && statusCode < 400) return;
    const quietRoutes = ["/api/lifecycle/:accessType", "/api/history", "/api/history/:tokenId",
      "/api/registrations/:registrationId/access-revocation",
      "/api/registrations/:registrationId/access-extension",
      "/api/registrations/:registrationId/access-reactivation",
      "/api/maintenance/godmode", "/api/maintenance/router-reconciliation",
      "/api/maintenance/router-cleanup", "/api/maintenance/guest-deletion-takeover"];
    const quietResponse = ["GET", "HEAD"].includes(request.method) && statusCode < 400 && quietRoutes.includes(route);
    const fields = {
      event: "guest_portal_admin_http_response", component: "admin_http",
      requestId: request.id, ...adminRequestTargets(request.params),
      actor: statusCode < 400 && route !== "/healthz" ? getRequestActor(request.headers).subject : null,
      method: request.method, route, statusCode, phase: "response_completed",
      outcome: statusCode >= 500 ? "failed" : statusCode >= 400 ? "rejected" : statusCode === 202 ? "accepted" : "succeeded",
      durationMs: Math.round(reply.elapsedTime * 100) / 100
    };
    const details = { ...fields, clientIp: request.ip, peerIp: request.raw.socket.remoteAddress ?? null };
    if (quietResponse) {
      return;
    } else {
      if (request.method === "GET" && route === "/" && statusCode === 200) {
        request.log.info({ ...fields, event: "admin_dashboard_access" }, "Admin dashboard accessed");
      } else if (statusCode >= 500) {
        request.log.error(fields, "Admin HTTP server error");
      } else if (statusCode >= 400) {
        request.log.warn(fields, "Admin HTTP request rejected");
      } else {
        request.log.info(fields, "Admin HTTP request completed");
      }
      request.log.debug({ ...details, event: "admin_http_diagnostic" }, "Admin HTTP diagnostic details");
    }
  } catch { /* Diagnostics must not affect the request outcome. */ }
});

app.addHook("onError", async (request, _reply, error) => {
  try {
    request.log.debug({ event: "admin_http_exception_diagnostic", component: "admin_http",
      requestId: request.id, ...adminRequestTargets(request.params), method: request.method,
      route: request.routeOptions.url ?? "(unmatched)", phase: "error_handling", outcome: "failed",
      reason: adminErrorCategory(error), errorCode: adminDiagnosticCode(error) }, "Sanitized admin HTTP exception");
  } catch { /* No original exception metadata is logged. */ }
});

function setNoStoreHeaders(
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
}

// views: see admin-prod-src-views.ts

app.addHook("onRequest", async (_request, reply) => {
  setNoStoreHeaders(reply);
});

registerAdminAuthGuard(app);
const godmodeCredentials = createGodmodeCredentials();
registerGodmodeRoutes(app, { credentials: godmodeCredentials });
registerAccessExtensionRoutes(app);
registerAccessReactivationRoutes(app);
registerHolidayApprovalRoutes(app);

app.addHook("onClose", async () => {
  await liveRouterReconciliation?.service.stop();
  liveRouterReconciliation = null;
});

app.get("/api/maintenance/router-reconciliation", async (request, reply) => {
  const actor = getRequestActor(request.headers);
  if (!authenticated(actor) || !actor.subject) {
    return reply.code(403).send({ error: t("msg.authenticated_administration_required") });
  }
  const status = (await liveRouterReconciliation?.service.getStatus()) ?? null;
  return { enabled: liveRouterReconciliation !== null, warning: liveRouterReconciliation?.warning ?? null, status };
});

app.post<{ Body: unknown }>("/api/maintenance/router-reconciliation/refresh", {
  bodyLimit: 1024,
  config: { rateLimit: { max: 2, timeWindow: "1 minute" } }
}, async (request, reply) => {
  const actor = getRequestActor(request.headers);
  if (!authenticated(actor) || !actor.subject || actor.subject.length > 256 ||
      !isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), "refresh-router-state")) {
    return reply.code(403).send({ error: t("msg.authenticated_same_origin_admin_action_required_2") });
  }
  const body = request.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !("confirmed" in body) || body.confirmed !== true) {
    return reply.code(400).send({ error: t("msg.explicit_confirmation_required") });
  }
  if (!liveRouterReconciliation) return reply.code(503).send({ error: t("msg.check_job_connection_not_available") });
  try {
    const status = await liveRouterReconciliation.service.refresh(actor.subject);
    return reply.code(202).send({ enabled: true, warning: liveRouterReconciliation.warning, status });
  } catch {
    return reply.code(503).send({ error: t("msg.check_job_not_confirmed_reload_status") });
  }
});

app.get("/healthz", async () => {
  await pool.query("SELECT 1");
  return { status: "ok" };
});

// Readiness for monitoring: also needs a fresh portal heartbeat. Not used by the Docker healthcheck on purpose:
// Traefik would otherwise hide the admin exactly when the portal is down and the admin is needed.
app.get("/readyz", async (_request, reply) => {
  await pool.query("SELECT 1");
  const portal = await portalReadiness(pool);
  return reply.code(portal === "ok" ? 200 : 503).send({ status: portal === "ok" ? "ok" : "not_ready", portal });
});

app.get("/admin-runtime-config.js", async (_request, reply) => {
  reply.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
  reply.header("Pragma", "no-cache");
  reply.header("Expires", "0");
  reply.header("X-Content-Type-Options", "nosniff");
  return reply.type("application/javascript; charset=utf-8").send(runtimeConfigScript("GUEST_ADMIN_CONFIG"));
});

app.get("/app-version.css", async (_request, reply) => {
  // Own file, not part of admin.css: a private branding stylesheet replaces admin.css completely.
  reply.header("Cache-Control", "public, max-age=300");
  reply.header("X-Content-Type-Options", "nosniff");
  return reply.type("text/css; charset=utf-8").send(APP_VERSION_CSS);
});

app.get("/admin.css", async (_request, reply) => {
  const stylesheet = await loadAdminStylesheet();
  return reply.type("text/css; charset=utf-8").send(stylesheet.css);
});

// Optional branding images next to custom.css (logo.svg|png|webp, favicon.svg|png|ico)
const brandingDirectory = process.env.ADMIN_BRANDING_DIR?.trim() || "/run/branding/admin";
app.get<{ Params: { asset: string } }>("/branding/:asset", async (request, reply) => {
  const name = request.params.asset;
  const asset = isBrandingAssetName(name) ? await loadBrandingAsset(brandingDirectory, name) : null;
  if (!asset) return reply.code(404).send({ status: "error", message: "Not found" });
  return reply.headers(brandingAssetHeaders(asset)).send(asset.body);
});
// Replace the optional branding markers in every HTML page (removed if no image exists)
app.addHook("onSend", async (_request, reply, payload) => {
  if (typeof payload !== "string" || !payload.includes("<!-- ")) return payload;
  // Never rewrite JSON/script bodies: a guest-chosen name containing a marker would break them (audit F3).
  if (!String(reply.getHeader("content-type") ?? "").toLowerCase().startsWith("text/html")) return payload;
  let html = payload;
  if (html.includes("<!-- branding:")) {
    const [logo, favicon] = await Promise.all([
      hasBrandingAsset(brandingDirectory, "logo"),
      hasBrandingAsset(brandingDirectory, "favicon")
    ]);
    html = applyBrandingMarkers(html, { logo, favicon });
  }
  // Runtime config with the texts of the browser scripts (same mechanism as the guest portal)
  if (html.includes("<!-- i18n:runtime-config -->")) {
    html = html.replace("<!-- i18n:runtime-config -->", () =>
      `<script src="/admin-runtime-config.js"></script>`);
  }
  // Language switcher (same as in the guest portal: ?lang=xx, remembered in a cookie)
  if (html.includes("<!-- i18n:language-switch -->")) {
    html = html.replace("<!-- i18n:language-switch -->", () => languageSwitchHtml());
  }
  return html;
});

// Browser code of the approval page
app.get("/admin-holiday.js", async (request, reply) => sendBrowserScript(request, reply,
  holidayApprovalBrowserScript(browserMessagesPrelude("GUEST_ADMIN_CONFIG"))));

// Compact approval page of a 30-day request (target of the Gotify link)
app.get<{ Params: { registrationId: string } }>("/holiday/:registrationId", async (request, reply) => {
  const actor = getRequestActor(request.headers);
  const raw = request.params.registrationId;
  const id = /^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : NaN;
  const body = Number.isSafeInteger(id) && id <= 2147483647
    ? await holidayApprovalPageBody(id, { escapeHtml })
    : null;
  return reply
    .code(body ? 200 : 404)
    .type("text/html; charset=utf-8")
    .send(page(body ?? `<section class="card"><div class="card-content"><p>${t("html.holiday_page_not_found")}</p>
      <p><a href="/">${t("html.holiday_page_back")}</a></p></div></section>`, actor, config.qr.autoRefreshSeconds));
});

app.get("/", async (request, reply) => {
  const actor = getRequestActor(request.headers);
  return reply
    .type("text/html; charset=utf-8")
    .send(
      page(dashboardHtml(
        godmodeCredentials.enabled ? routerReconciliationMarkup() : ""
      ), actor, config.qr.autoRefreshSeconds)
    );
});

// Dashboard browser code (revalidated via ETag, so the browser downloads it only after a change).
app.get("/admin.js", async (request, reply) => sendBrowserScript(request, reply, dashboardBrowserScript(
  godmodeCredentials.enabled ? routerReconciliationBrowserScript() : "",
  accessResumeBrowserScript() + budgetResetBrowserScript()
)));

registerGuestRoutes(app);
registerReadApi(app, pool, readApiToken(), config.qr.tokenTtlMinutes);
const issuerFile = process.env.HA_QR_ISSUE_TOKEN_FILE;
const issuerKey = issuerFile ? readIssuerFile(issuerFile, "utf8").trim() : "";
if (issuerFile && !/^[0-9a-f]{64}$/.test(issuerKey)) throw new Error("Invalid QR issuer configuration");
app.post("/api/ha/qr/issue", { bodyLimit: 1024, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
  reply.header("Cache-Control", "no-store");
  const auth = request.headers.authorization || "";
  const digest = (s: string) => issuerHash("sha256").update(s).digest();
  if (!issuerKey || !issuerEqual(digest(auth), digest(`Bearer ${issuerKey}`))) return reply.code(401).send({error:"Unauthorized"});
  if (request.headers.origin !== undefined || request.headers["sec-fetch-mode"] !== undefined || request.raw.url !== "/api/ha/qr/issue" || request.body !== undefined) return reply.code(400).send({error:"Invalid request"});
  const issued = await issueQr("day", "Homeassistant");
  const svg = await QRCode.toString(new URL(`/qr/${issued.rawToken}`, config.qr.publicBaseUrl).toString(), {type:"svg", errorCorrectionLevel:"M", margin:4});
  return reply.send({qrSvgBase64:Buffer.from(svg).toString("base64"), expiresAt:issued.expiresAt});
});

app.setErrorHandler((error, request, reply) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    error.statusCode === 429
  ) {
    return reply.code(429).send({ error: t("msg.too_many_requests_wait_moment_try") });
  }

  request.log.error(
    { event: "guest_portal_admin_request_failed", err: error },
    "Guest portal admin request failed"
  );

  if (!reply.sent) {
    reply.status(500).send({ error: "Internal server error." });
  }
});

async function start(): Promise<void> {
  await assertGuestDatabaseBoundary(pool, app.log);
  liveRouterReconciliation = createQueuedRouterReconciliation({
    pool,
    onFailure: phase => {
      app.log.warn({ event: "admin_router_reconciliation_failed", component: "admin_maintenance", phase, outcome: "failed" },
        "Router reconciliation failed");
    }
  });
  if (liveRouterReconciliation?.warning) app.log.warn({
    event: "admin_router_transport_warning", component: "admin_maintenance",
    warning: liveRouterReconciliation.warning, phase: "configuration", outcome: "warning"
  }, "Router transport security warning");
  await app.listen({ host: config.host, port: config.port });
  app.log.info({ event: "guest_portal_admin_started", component: "admin", phase: "startup",
    outcome: "succeeded", version: APP_VERSION, port: config.port, logLevel: adminLogLevel() }, "Guest portal admin started");
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "Shutting down guest portal admin");
  await app.close();
  await closeDatabase();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

void start().catch(async (error) => {
  logAdminFailure(app.log, "admin_startup_failed", error, "startup");
  process.exitCode = 1;
  await app.close().catch(() => undefined);
  await closeDatabase().catch(() => undefined);
});
