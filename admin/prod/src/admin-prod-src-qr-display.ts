import { readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import QRCode from "qrcode";
import { escapeHtml } from "./admin-prod-src-html.js";
import { t } from "./admin-prod-src-i18n.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import type { IssuedQr, QrLifecycle } from "./admin-prod-src-qr-service.js";

// Display page for a wall tablet (Home Assistant iframe): shows a day-guest QR code only after a button click.
// Own route, own secret in the path, no Authentik (an iframe cannot sign in), day guests only (never holiday).
// The page never shows the pairing code, the QR token as text or any guest data.

export const QR_DISPLAY_PREFIX = "/qr-display/";

export type QrDisplayDeps = {
  issue: (accessType: "day", hostGuestName: string | null) => Promise<IssuedQr>;
  lifecycle: (tokenId: number) => Promise<Pick<QrLifecycle, "tokenStatus"> | null>;
};

export type QrDisplayOptions = {
  token: string | null;
  publicBaseUrl: string;
  adminOrigin: string | undefined;
  frameAncestors: string;
  hostGuestName: string;
  ttlMinutes: number;
  wifiSsid?: string;
};

export function qrDisplayToken(env: NodeJS.ProcessEnv = process.env): string | null {
  let token = env.QR_DISPLAY_TOKEN?.trim() ?? "";
  const file = env.QR_DISPLAY_TOKEN_FILE?.trim();
  if (!token && file) token = readFileSync(file, "utf8").trim();
  if (!token) return null;
  if (token.length < 32) throw new Error("QR_DISPLAY_TOKEN must be at least 32 characters long.");
  return token;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

// Only four states leave the server: nothing about the guest, the registration or the device.
export function displayState(tokenStatus: string | null | undefined): "available" | "reserved" | "done" | "ended" {
  switch (tokenStatus) {
    case "available": return "available";
    case "reserved": return "reserved";
    case "consumed": case "active": case "verified": case "pending": return "done";
    default: return "ended";
  }
}

const SCRIPT = `(() => {
  const root = document.getElementById("qd");
  const token = location.pathname.split("/")[3];
  const base = "/qr-display/day/" + token;
  const $ = (id) => document.getElementById(id);
  let timer = null, poll = null, expires = 0;
  const show = (name) => { for (const s of root.querySelectorAll("[data-view]")) s.hidden = s.dataset.view !== name; };
  const reset = (message) => {
    clearInterval(timer); clearInterval(poll); $("qr").removeAttribute("src");
    $("note").textContent = message || ""; show("idle");
  };
  const tick = () => {
    const left = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
    $("left").textContent = Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
    if (left <= 0) reset($("t-ended").textContent);
  };
  const check = async () => {
    try {
      const r = await fetch(base + "/status", { cache: "no-store" });
      if (!r.ok) return;
      const s = (await r.json()).state;
      if (s === "reserved") $("hint").textContent = $("t-reserved").textContent;
      if (s === "done") { reset($("t-done").textContent); }
      if (s === "ended") { reset($("t-ended").textContent); }
    } catch { /* next poll */ }
  };
  $("go").addEventListener("click", async () => {
    $("go").disabled = true; $("note").textContent = "";
    try {
      const r = await fetch(base + "/issue", { method: "POST", cache: "no-store",
        headers: { "x-guest-admin-action": "qr-display-issue" } });
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      $("qr").src = "data:image/svg+xml;base64," + d.qrSvgBase64;
      $("hint").textContent = $("t-hint").textContent;
      expires = new Date(d.expiresAt).getTime();
      show("qr"); tick();
      timer = setInterval(tick, 1000); poll = setInterval(check, 3000);
    } catch { $("note").textContent = $("t-error").textContent; show("idle"); }
    finally { $("go").disabled = false; }
  });
})();
`;

function pageHtml(ttlMinutes: number, ssid = ""): string {
  return `<!doctype html>
<html lang="${escapeHtml(t("meta.locale"))}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(t("html.qr_display_title"))}</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;font-family:system-ui,sans-serif;color:#edf6f8;text-align:center;background:radial-gradient(circle at 8% 4%,rgba(102,194,200,.15),transparent 31rem),#0c141b}
main{box-sizing:border-box;max-width:34rem;margin:0 auto;padding:.9rem}
.card{padding:1.3rem 1.1rem 1.2rem;border:1px solid rgba(188,218,228,.14);border-radius:22px;background:linear-gradient(160deg,rgba(29,45,56,.98),rgba(19,33,43,.98))}
h1{font-size:1.3rem;margin:0 0 .5rem;color:#edf6f8;letter-spacing:-.02em}
button{width:100%;font:inherit;font-size:1.15rem;font-weight:700;padding:.95rem 1rem;border:0;border-radius:13px;background:#66c2c8;color:#062126}
button:hover{background:#85d6da}
button:disabled{opacity:.5}
img{width:min(70vw,48vh,20rem);height:auto;background:#fff;border-radius:14px;padding:.5rem}
p{margin:.7rem 0;color:#aabdc5;line-height:1.5}.big{font-size:1.25rem;color:#edf6f8}.muted{color:#7f98a3}
.wifi{color:#66c2c8}
.ph{box-sizing:border-box;width:calc(min(70vw,48vh,20rem) + 1rem);aspect-ratio:1;margin:0 auto;padding:1rem;display:flex;flex-direction:column;align-items:center;justify-content:center;border:2px dashed rgba(102,194,200,.35);border-radius:14px}
[hidden]{display:none!important}
</style></head><body><main id="qd"><div class="card">
<h1>${escapeHtml(t("html.qr_display_title"))}</h1>
${ssid ? `<p class="wifi">${escapeHtml(t("html.qr_display_wifi", { ssid }))}</p>` : ""}
<section data-view="idle"><div class="ph"><button id="go" type="button">${escapeHtml(t("html.qr_display_issue"))}</button>
<p id="note" class="muted"></p></div></section>
<section data-view="qr" hidden><img id="qr" alt="${escapeHtml(t("html.qr_display_alt"))}">
<p id="hint"></p>
<p class="big">${escapeHtml(t("html.qr_display_remaining"))} <span id="left"></span></p></section>
<div hidden><span id="t-hint">${escapeHtml(t("html.qr_display_hint", { minutes: ttlMinutes }))}</span>
<span id="t-reserved">${escapeHtml(t("html.qr_display_reserved"))}</span>
<span id="t-done">${escapeHtml(t("html.qr_display_done"))}</span>
<span id="t-ended">${escapeHtml(t("html.qr_display_ended"))}</span>
<span id="t-error">${escapeHtml(t("html.qr_display_error"))}</span></div>
<script src="/qr-display/display.js"></script>
</div></main></body></html>`;
}

export function registerQrDisplay(app: FastifyInstance, deps: QrDisplayDeps, options: QrDisplayOptions): void {
  if (!options.token) return;
  const expected = digest(options.token);
  const tokenOk = (value: unknown) => typeof value === "string" && timingSafeEqual(digest(value), expected);

  // The iframe may only be embedded by Home Assistant; all other admin pages keep frame-ancestors 'none'.
  const secure = (reply: FastifyReply, contentType: string) => {
    reply.removeHeader("x-frame-options");
    reply.header("Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src data:; connect-src 'self'; ` +
      `base-uri 'none'; form-action 'none'; frame-ancestors ${options.frameAncestors}`);
    reply.header("Cache-Control", "no-store");
    reply.type(contentType);
  };

  // Token of the QR code issued through this page (in memory). The status route only ever reports this one.
  let current: number | null = null;

  app.register(async scope => {
    scope.get("/qr-display/display.js", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
      async (_request, reply) => { secure(reply, "application/javascript; charset=utf-8"); return reply.send(SCRIPT); });

    scope.get<{ Params: { token: string } }>("/qr-display/day/:token",
      { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async (request, reply) => {
        if (!tokenOk(request.params.token)) return reply.code(404).send({ error: "Not found." });
        secure(reply, "text/html; charset=utf-8");
        return reply.send(pageHtml(options.ttlMinutes, options.wifiSsid));
      });

    scope.post<{ Params: { token: string } }>("/qr-display/day/:token/issue",
      { bodyLimit: 1024, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
      async (request, reply) => {
        if (!tokenOk(request.params.token)) return reply.code(404).send({ error: "Not found." });
        if (!isSameOriginAdminAction(request.headers, options.adminOrigin, "qr-display-issue")) {
          return reply.code(403).send({ error: "Same-origin action required." });
        }
        const issued = await deps.issue("day", options.hostGuestName);
        current = issued.tokenId;
        const url = new URL(`/qr/${issued.rawToken}`, options.publicBaseUrl).toString();
        const svg = await QRCode.toString(url, {
          type: "svg", errorCorrectionLevel: "M", margin: 1, color: { dark: "#10242a", light: "#ffffff" }
        });
        request.log.info({ event: "guest_portal_admin_qr_display_issued", tokenId: issued.tokenId,
          phase: "qr_display_issue", outcome: "succeeded" }, "Guest portal QR issued for display");
        secure(reply, "application/json; charset=utf-8");
        // Only the image and the expiry leave the server, not the raw token as text.
        return reply.send({ qrSvgBase64: Buffer.from(svg).toString("base64"), expiresAt: issued.expiresAt });
      });

    scope.get<{ Params: { token: string } }>("/qr-display/day/:token/status",
      { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
      async (request, reply) => {
        if (!tokenOk(request.params.token)) return reply.code(404).send({ error: "Not found." });
        const lifecycle = current === null ? null : await deps.lifecycle(current);
        secure(reply, "application/json; charset=utf-8");
        return reply.send({ state: displayState(lifecycle?.tokenStatus) });
      });
  });
}
