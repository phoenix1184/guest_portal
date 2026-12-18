import { registerLanguageHook, renderPage, runtimeConfigScript } from "./lib/prod-src-lib-i18n.js";
import { startAccessReactivationWorker } from "./lib/prod-src-lib-access-reactivation-worker.js";
import { startPortalHeartbeat } from "./lib/prod-src-lib-portal-heartbeat.js";
import { createPortalRouterReconciliation } from "./lib/prod-src-lib-router-reconciliation-runtime.js";
import { startAccessExtensionWorker } from "./lib/prod-src-lib-access-extension-worker.js";
import { isIP } from "node:net";
import { errorCategory, installHttpErrorHandler } from "./lib/prod-src-lib-http-errors.js";
import { logAppFailure } from "./lib/prod-src-lib-app-failure-logging.js";
import Fastify, { LogController } from "fastify";
import fastifyStatic from "@fastify/static";
import { loadPortalStylesheet } from "./prod-src-stylesheet.js";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyHelmet from "@fastify/helmet";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./prod-src-config.js";
import { connectionConfig, pool } from "./db/prod-src-db-index.js";
import { createPgWakeupListener, createWorkerPulse, type WorkerPulse } from "./lib/prod-src-lib-worker-pulse.js";
import { assertGuestDatabaseBoundary } from "./lib/prod-src-lib-db-boundary.js";
import { healthRoutes } from "./routes/prod-src-routes-health.js";
import { dbHealthRoutes } from "./routes/prod-src-routes-db-health.js";
import { registerRoutes } from "./routes/prod-src-routes-register.js";
import { verifyEmailOtpRoutes } from "./routes/prod-src-routes-verify-email-otp.js";
import { emailVerifyRoutes } from "./routes/prod-src-routes-email-verify.js";
import { portalStateRoutes } from "./routes/prod-src-routes-portal-state.js";
import { capportRoutes } from "./routes/prod-src-routes-capport.js";
import { qrScanRoutes } from "./routes/prod-src-routes-qr-scan.js";
import { qrPairRoutes } from "./routes/prod-src-routes-qr-pair.js";
import { startGuestAccessWorker } from "./lib/prod-src-lib-guest-access-worker.js";
import { setBudgetAlertHandler } from "./lib/prod-src-lib-otp-security-budget.js";
import { sendBudgetAlert } from "./lib/prod-src-lib-gotify.js";
import { startExpiryCleanupWorker } from "./lib/prod-src-lib-expiry-cleanup-worker.js";
import { smsRegistrationRoutes } from "./routes/prod-src-routes-sms-registration.js";
import { createSmsSender } from "./lib/prod-src-lib-sms.js";
import { activateAndLoginHotspotAccess } from "./routes/prod-src-routes-activate-hotspot-access.js";
import { createSmsDeviceAuthorization } from "./lib/prod-src-lib-sms-device-authorization.js";
import { MikroTikClient } from "./lib/prod-src-lib-mikrotik-client.js";
import { readFile } from "node:fs/promises";
import { APP_VERSION, APP_VERSION_CSS, APP_VERSION_LABEL } from "./lib/prod-src-lib-version.js";
import { applyBrandingMarkers, brandingAssetHeaders, hasBrandingAsset, isBrandingAssetName, loadBrandingAsset } from "./lib/prod-src-lib-branding-assets.js";

setBudgetAlertHandler(sendBudgetAlert);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let listenerStartLogged = false;
const app = Fastify({
  trustProxy: config.trustedProxyCidrs,
  logger: {
    hooks: {
      logMethod(args, method, level) {
        if (level === 30 && args.length === 1 && typeof args[0] === "string" &&
            /^Server listening at https?:\/\//.test(args[0])) {
          if (listenerStartLogged) return;
          method.call(this, { event: "guest_http_listener_started" }, "Guest portal listener started");
          listenerStartLogged = true;
          return;
        }
        method.apply(this, args);
      }
    },
    serializers: {
      msg: (_message: unknown) => "Guest portal log event",
      err: (error: unknown) => ({ type: "SanitizedError", message: "Guest portal operation failed", stack: "", reason: errorCategory(error) }),
      error: (error: unknown) => ({ type: "SanitizedError", message: "Guest portal operation failed", stack: "", reason: errorCategory(error) })
    },
    level: config.logLevel,
    base: null,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.set-cookie",
        "password",
        "mikrotikPassword",
        "token",
        "otpCode",
        "verificationToken"
      ],
      censor: "[REDACTED]"
    }
  },
  logController: new LogController({
    disableRequestLogging: true
  })
});

// Language of every request (?lang= > cookie > Accept-Language > DEFAULT_LANGUAGE), used by t()
registerLanguageHook(app);
installHttpErrorHandler(app);

// Apply cache protection to successful, rejected and failed responses alike.
app.addHook("onSend", async (_request, reply, payload) => {
  reply.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
  reply.header("Pragma", "no-cache");
  reply.header("Expires", "0");
  return payload;
});

const requestStartedAt = new WeakMap<object, number>();
const diagnosticIp = (value: unknown): string | null =>
  typeof value === "string" && value.length <= 45 && isIP(value) !== 0 ? value : null;
const safeDiagnosticCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "08000", "08001", "08003", "08006", "08004", "08007", "08P01",
  "57P01", "57P02", "57P03", "53300", "40001", "40P01", "55P03", "57014",
  "23502", "23503", "23505", "23514", "22001", "22P02",
  "FST_ERR_VALIDATION", "FST_ERR_CTP_INVALID_JSON_BODY", "FST_ERR_CTP_BODY_TOO_LARGE",
  "FST_ERR_CTP_INVALID_MEDIA_TYPE"
]);
const diagnosticCode = (error: unknown): string => {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    try {
      const code: unknown = Object.getOwnPropertyDescriptor(current, "code")?.value;
      if (typeof code === "string" && safeDiagnosticCodes.has(code)) return code;
      current = Object.getOwnPropertyDescriptor(current, "cause")?.value;
    } catch { return "unclassified"; }
  }
  return "unclassified";
};
const requestDurationMs = (request: object): number =>
  Math.round(Math.max(0, performance.now() - (requestStartedAt.get(request) ?? performance.now())) * 100) / 100;

app.addHook("onRequest", async (request) => {
  requestStartedAt.set(request, performance.now());
  try {
    request.log = request.log.child({ component: "guest_http" });
  } catch { /* Diagnostics must not affect authorization or responses. */ }
});

app.addHook("onError", async (request, _reply, error) => {
  try {
    request.log.debug({ event: "guest_http_exception_diagnostic",
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      phase: "error_handling", outcome: "failed", reason: errorCategory(error),
      errorCode: diagnosticCode(error), durationMs: requestDurationMs(request) },
    "Sanitized HTTP exception diagnostic");
  } catch { /* Never expose the original exception or change the response. */ }
});

app.addHook("onResponse", async (request, reply) => {
  try {
    if (reply.statusCode < 400) return;
    const chain = request.ips ?? [];
    request.log.debug({ event: "guest_http_failure_context",
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      peerIp: diagnosticIp(request.raw.socket.remoteAddress),
      clientIp: diagnosticIp(request.ip),
      proxyChain: chain.slice(0, 16).map(diagnosticIp).filter((ip): ip is string => ip !== null),
      proxyChainTruncated: chain.length > 16,
      proxyChainSource: "fastify_request_ips",
      trustProxyEnabled: config.trustedProxyCidrs !== false,
      forwardedForPresent: request.headers["x-forwarded-for"] !== undefined,
      phase: "response_completed", outcome: reply.statusCode >= 500 ? "failed" : "rejected",
      statusCode: reply.statusCode, durationMs: requestDurationMs(request) },
    "Guest HTTP failure context");
  } catch { /* Includes explicit error responses without logging their bodies. */ }
});

try {
  app.log.debug({ event: "guest_proxy_configuration", trustProxyEnabled: config.trustedProxyCidrs !== false,
    trustedProxyCidrs: config.trustedProxyCidrs || [], guestNetworkCidr: config.qr.guestNetworkCidr },
  "Guest proxy configuration");
} catch { /* Diagnostic startup logging is non-critical. */ }

// Security hardening: global security headers (X-Frame-Options: DENY, X-Content-Type-Options: nosniff, etc.)
let startupPhase = "plugin_registration";
try {
await app.register(fastifyHelmet, {
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'"],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      baseUri: ["'none'"],
      objectSrc: ["'none'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
});

// Security hardening: rate limiting against DoS and brute force
await app.register(fastifyRateLimit, {
  max: 60,
  timeWindow: "1 minute"
});

app.get("/portal-runtime-config.js", async (_request, reply) => {
  reply.header(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, private"
  );
  reply.header("Pragma", "no-cache");
  reply.header("Expires", "0");
  reply.header("X-Content-Type-Options", "nosniff");

  return reply
    .type("application/javascript; charset=utf-8")
    .send(
      runtimeConfigScript("GUEST_PORTAL_CONFIG", { guestWifiSsid: config.guestWifiSsid, emailCodeLength: config.otp.length, qrCodeLength: config.qr.pairingCodeLength, qrEnabled: config.qr.enabled, showQr: config.qr.enabled || config.ui.qrShowWhenDisabled, showSms: config.sms.enabled || config.ui.smsShowWhenDisabled, smsEnabled: config.sms.enabled, smsCodeLength: config.sms.enabled ? config.sms.otpLength : 6, smsResendCooldownSeconds: config.sms.enabled ? config.sms.resendCooldownSeconds : 60 })
    );
});

app.get("/app-version.css", async (_request, reply) => {
  // Own file, not part of portal.css: a private branding stylesheet replaces portal.css completely.
  reply.header("Cache-Control", "public, max-age=300");
  reply.header("X-Content-Type-Options", "nosniff");
  return reply.type("text/css; charset=utf-8").send(APP_VERSION_CSS);
});

app.get("/portal.css", async (_request, reply) => {
  const { css } = await loadPortalStylesheet();
  reply.header("X-Content-Type-Options", "nosniff");
  return reply.type("text/css; charset=utf-8").send(css);
});

// Optional branding images next to custom.css (logo.svg|png|webp, favicon.svg|png|ico)
const brandingDirectory = process.env.PORTAL_BRANDING_DIR?.trim() || "/run/branding/app";
app.get<{ Params: { asset: string } }>("/branding/:asset", async (request, reply) => {
  const name = request.params.asset;
  const asset = isBrandingAssetName(name) ? await loadBrandingAsset(brandingDirectory, name) : null;
  if (!asset) return reply.code(404).send({ status: "error", message: "Not found" });
  return reply.headers(brandingAssetHeaders(asset)).send(asset.body);
});

await app.register(fastifyStatic, {
  root: path.join(__dirname, "../../../public"),
  prefix: "/",
  dotfiles: "deny",
  index: false,
  redirect: false,
  list: false,
  cacheControl: false,
  etag: false,
  lastModified: false,
  allowedPath: (pathName) => [
    "index.html", "app.js"
  ].includes(pathName.startsWith("/") ? pathName.slice(1) : pathName)
});

await app.register(healthRoutes);
await app.register(dbHealthRoutes);
await app.register(registerRoutes);
await app.register(verifyEmailOtpRoutes);
await app.register(emailVerifyRoutes);
await app.register(portalStateRoutes);
await app.register(capportRoutes);
await app.register(qrScanRoutes);
await app.register(qrPairRoutes);
if (config.sms.enabled) {
  // SMS registration is only exposed when explicitly enabled (SMS_ENABLED=true).
  await app.register(smsRegistrationRoutes({
    pool,
    sms: config.sms,
    sender: createSmsSender(config.sms, config.appEnv, fetch, app.log),
    authorizeDevice: createSmsDeviceAuthorization({
      guestNetworkCidr: config.qr.guestNetworkCidr,
      mikrotikClient: new MikroTikClient(config.mikrotik)
    }),
    activate: (registrationId, deviceId) => activateAndLoginHotspotAccess(registrationId, app.log, deviceId),
    guestWifiSsid: config.guestWifiSsid,
    publicBaseUrl: config.publicBaseUrl,
    maxDevicesPerAccess: config.access.maxDevicesPerAccess,
    locale: config.locale,
    logger: app.log
  }));
}

app.get("/", async (_request, reply) => {
  const html = await readFile(path.join(__dirname, "../../../public/index.html"), "utf8");
  const [logo, favicon] = await Promise.all([
    hasBrandingAsset(brandingDirectory, "logo"),
    hasBrandingAsset(brandingDirectory, "favicon")
  ]);
  return reply.type("text/html; charset=utf-8").send(renderPage(applyBrandingMarkers(html, { logo, favicon })).replace("<!-- app:version -->", `<p class="app-version">${APP_VERSION_LABEL}</p>`));
});

  let reconciliation: ReturnType<typeof createPortalRouterReconciliation> | undefined;
  // One shared beat for the queue workers: 5 s while there is work, 30 s when idle, and an
  // immediate beat when the database announces new work (NOTIFY guest_portal_work).
  let pulse: WorkerPulse | undefined;
  if (process.env.APP_ENV?.trim() !== "test") {
    pulse = createWorkerPulse({ listener: createPgWakeupListener(connectionConfig), logger: app.log });
    const stopPulse = pulse.stop;
    app.addHook("onClose", async () => { await stopPulse(); });
  }
  if (process.env.APP_ENV?.trim() !== "test") {
    startupPhase = "database_boundary";
    await assertGuestDatabaseBoundary(pool, app.log);
    startupPhase = "reconciliation_schema";
    await pool.query({
      text: "SELECT id,status,claim_token,lease_until,attempt_count,started_at,completed_at,result_json,error_code,transport_warning,requested_by,requested_at FROM public.router_reconciliation_jobs LIMIT 0",
      query_timeout: 12000
    } as import("pg").QueryConfig & { query_timeout: number });
    reconciliation = createPortalRouterReconciliation({
      pool, mikrotik: config.mikrotik,
      onFailure: phase => {
        app.log.warn({ event: "router_reconciliation_failed", component: "guest_maintenance", phase, outcome: "failed" },
          "Router reconciliation failed");
      }
    });
    startupPhase = "extension_worker";
    const stopExtensionWorker = await startAccessExtensionWorker(app.log, { pulse });
    app.addHook("onClose", async () => { await stopExtensionWorker(); });
  }
  startupPhase = "revocation_worker";
  const stopWorker = await startGuestAccessWorker(app.log, { reconciliation, pulse });
  app.addHook("onClose", async () => { await stopWorker(); });
  startupPhase = "reactivation_worker";
  const stopReactivationWorker = await startAccessReactivationWorker(app.log, { pulse });
  app.addHook("onClose", async () => { await stopReactivationWorker(); });
  startupPhase = "expiry_cleanup_worker";
  const stopExpiryCleanupWorker = await startExpiryCleanupWorker(app.log);
  app.addHook("onClose", async () => { await stopExpiryCleanupWorker(); });
  // Hooks cannot be added once the server listens, so the heartbeat starts here.
  const stopHeartbeat = startPortalHeartbeat(app.log);
  app.addHook("onClose", async () => { stopHeartbeat(); });
  startupPhase = "http_listener";
  await app.listen({
    port: config.port,
    host: "0.0.0.0"
  });

  app.log.info(
    {
      event: "guest_portal_started",
      version: APP_VERSION,
      port: config.port,
      logLevel: config.logLevel
    },
    "Guest portal started"
  );
} catch (error) {
  logAppFailure(app.log, "guest_portal_startup_failed", error, startupPhase);

  process.exit(1);
}

// Graceful shutdown. As PID 1 in a container, Node ignores SIGTERM without a handler, so Docker
// would kill the portal after its stop timeout (10 s). Stop accepting requests, let every worker
// finish its current run (onClose hooks), close the database pool and exit. If something hangs,
// the timer ends the process itself before Docker's SIGKILL.
const SHUTDOWN_TIMEOUT_MS = 8_000;
let shuttingDown = false;

async function shutdown(signal: "SIGTERM" | "SIGINT"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ event: "guest_portal_shutdown_started", signal }, "Guest portal shutting down");
  const force = setTimeout(() => {
    app.log.error({ event: "guest_portal_shutdown_forced", signal, timeoutMs: SHUTDOWN_TIMEOUT_MS },
      "Guest portal shutdown timed out");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();
  try {
    await app.close();
    await pool.end();
    app.log.info({ event: "guest_portal_shutdown_completed", signal }, "Guest portal stopped");
    process.exit(0);
  } catch (error) {
    logAppFailure(app.log, "guest_portal_shutdown_failed", error, "shutdown");
    process.exit(1);
  }
}

process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
process.once("SIGINT", () => { void shutdown("SIGINT"); });
