// E2E test doubles, no dependencies (node:24). Never used in production.
//
// :443  TLS reverse proxy that plays Traefik + Authentik: terminates HTTPS for *.e2e.test with a
//       throw-away certificate, sets the identity header and forwards to the services.
// :8080 MikroTik RouterOS REST double (/rest/ip/hotspot/...), SMS webhook (/__sms), Gotify
//       (/message) and a control API (/__mock/...) that the tests use to seed, inspect and reset.
// :2525 SMTP sink (plain SMTP with AUTH) that keeps every mail, decoded, for the tests.
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";

const env = (name, fallback) => process.env[name]?.trim() || fallback;
const IDENTITY_HEADER = env("E2E_IDENTITY_HEADER", "x-authentik-username").toLowerCase();
const IDENTITY = env("E2E_IDENTITY", "e2e-admin");
const SMS_TOKEN = env("E2E_SMS_TOKEN", "");
const GOTIFY_TOKEN = env("E2E_GOTIFY_TOKEN", "");
const UPSTREAMS = {
  "admin.e2e.test": env("E2E_ADMIN_UPSTREAM", "http://admin:3000"),
  "gast.e2e.test": env("E2E_PORTAL_UPSTREAM", ""),
  "verify.e2e.test": env("E2E_PORTAL_UPSTREAM", "")
};

// ---------------------------------------------------------------- RouterOS double
const COLLECTIONS = ["user", "active", "cookie", "host"];
let state;
function reset() {
  state = { nextId: 1, requests: [], mails: [], sms: [], gotify: [],
    ...Object.fromEntries(COLLECTIONS.map((name) => [name, []])) };
}
reset();

function addEntry(collection, fields) {
  const entry = { ".id": `*${(state.nextId++).toString(16).toUpperCase()}`, ...fields };
  state[collection].push(entry);
  return entry;
}

// RouterOS REST ".query": only "field=value" terms are evaluated, other operators are ignored.
function matches(entry, query) {
  if (!Array.isArray(query)) return true;
  return query.every((term) => {
    const match = typeof term === "string" && /^([^=<>~#!]+)=(.*)$/.exec(term);
    return !match || String(entry[match[1]] ?? "") === match[2];
  });
}
function project(entry, proplist) {
  if (!Array.isArray(proplist)) return entry;
  return Object.fromEntries(proplist.filter((key) => key in entry).map((key) => [key, entry[key]]));
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? "" : JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return undefined; }
}

async function router(req, res) {
  const url = new URL(req.url, "http://mock");
  const body = await readBody(req);
  if (url.pathname === "/__mock/health") return json(res, 200, { ok: true });
  if (url.pathname === "/__mock/reset" && req.method === "POST") { reset(); return json(res, 200, { ok: true }); }
  if (url.pathname === "/__mock/state") return json(res, 200, state);
  if (url.pathname === "/__mock/seed" && req.method === "POST") {
    for (const name of COLLECTIONS) for (const fields of body?.[name] ?? []) addEntry(name, fields);
    return json(res, 200, state);
  }

  // SMS provider "webhook": same contract as documented in app/docs/SMS_PROVIDERS.md.
  if (url.pathname === "/__sms" && req.method === "POST") {
    if (req.headers.authorization !== `Bearer ${SMS_TOKEN}`) return json(res, 401, { error: "bad token" });
    if (body?.to === "+41790009999") return json(res, 422, { error: "rejected by test" });
    state.sms.push({ ...body, receivedAt: new Date().toISOString() });
    return json(res, 202, { accepted: true });
  }
  if (url.pathname === "/message" && req.method === "POST") {
    if (url.searchParams.get("token") !== GOTIFY_TOKEN) return json(res, 401, { error: "bad token" });
    state.gotify.push({ ...body, receivedAt: new Date().toISOString() });
    return json(res, 200, { id: state.gotify.length });
  }

  const match = /^\/rest\/ip\/hotspot\/(user|active|cookie|host)(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return json(res, 404, { error: 404, message: "no such command" });
  if (body === undefined) return json(res, 400, { error: 400, message: "invalid JSON" });
  const [, collection, action] = match;
  state.requests.push({ method: req.method, path: url.pathname, body });
  const list = state[collection];

  if (!action && req.method === "GET") return json(res, 200, list);
  if (action === "print" && req.method === "POST") {
    return json(res, 200, list.filter((entry) => matches(entry, body[".query"])).map((entry) => project(entry, body[".proplist"])));
  }
  if (!action && req.method === "PUT") return json(res, 201, addEntry(collection, body));
  if (action === "add" && req.method === "POST") return json(res, 200, { ret: addEntry(collection, body)[".id"] });
  if (action === "login" && req.method === "POST" && collection === "active") {
    addEntry("active", { user: body.user, address: body.ip ?? body.address, "mac-address": body["mac-address"] });
    return json(res, 200, []);
  }
  if (action === "remove" && req.method === "POST") {
    const ids = String(body[".id"] ?? "").split(",");
    state[collection] = list.filter((entry) => !ids.includes(entry[".id"]));
    return json(res, 200, []);
  }
  const index = list.findIndex((entry) => entry[".id"] === decodeURIComponent(action ?? ""));
  if (index < 0) return json(res, 404, { error: 404, message: "no such item" });
  if (req.method === "GET") return json(res, 200, list[index]);
  if (req.method === "PATCH") { Object.assign(list[index], body); return json(res, 200, list[index]); }
  if (req.method === "DELETE") { list.splice(index, 1); return json(res, 204); }
  return json(res, 405, { error: 405, message: "method not allowed" });
}

createHttpServer((req, res) => {
  router(req, res).catch(() => json(res, 500, { error: 500, message: "mock failure" }));
}).listen(8080, () => console.log("e2e mocks: RouterOS double on :8080"));

// ---------------------------------------------------------------- TLS proxy (Traefik + Authentik)
const tls = { key: readFileSync("/e2e/certs/key.pem"), cert: readFileSync("/e2e/certs/cert.pem") };
createHttpsServer(tls, (req, res) => {
  const host = String(req.headers.host ?? "").split(":", 1)[0].toLowerCase();
  const upstream = UPSTREAMS[host];
  if (!upstream) return json(res, 502, { error: "no upstream for host" });
  const target = new URL(upstream);
  const headers = { ...req.headers };
  // Like the forward-auth chain: never trust an identity header from the client.
  for (const name of Object.keys(headers)) if (name.toLowerCase() === IDENTITY_HEADER) delete headers[name];
  if (host === "admin.e2e.test" && req.headers["x-e2e-anonymous"] !== "1") headers[IDENTITY_HEADER] = IDENTITY;
  delete headers["x-e2e-anonymous"];
  headers["x-forwarded-proto"] = "https";
  headers["x-forwarded-host"] = req.headers.host ?? host;
  // Each test guest gets its own address in the guest network (x-e2e-client-ip), like Traefik passing
  // on the real client IP; otherwise all guests would share the runner IP and its rate limit.
  const clientIp = String(req.headers["x-e2e-client-ip"] ?? "");
  delete headers["x-e2e-client-ip"];
  headers["x-forwarded-for"] = /^\d{1,3}(\.\d{1,3}){3}$/.test(clientIp) ? clientIp : (req.socket.remoteAddress ?? "");
  const forward = httpRequest({ hostname: target.hostname, port: target.port || 80, method: req.method,
    path: req.url, headers }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  forward.on("error", () => { if (!res.headersSent) json(res, 502, { error: "upstream unavailable" }); else res.destroy(); });
  req.pipe(forward);
}).listen(443, () => console.log("e2e mocks: TLS proxy on :443"));

// ---------------------------------------------------------------- SMTP sink
function decodeQuotedPrintable(text) {
  const bytes = [];
  const soft = text.replace(/=\r?\n/g, "");
  for (let i = 0; i < soft.length; i++) {
    if (soft[i] === "=" && /^[0-9A-F]{2}$/i.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16)); i += 2;
    } else bytes.push(...Buffer.from(soft[i], "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}
// Readable text of a MIME mail: every base64 or quoted-printable part decoded.
function decodeMail(raw) {
  const parts = [];
  const pattern = /Content-Transfer-Encoding:[ \t]*(base64|quoted-printable)[ \t]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)(?=\r?\n--|$)/gi;
  for (const [, encoding, body] of raw.matchAll(pattern)) {
    parts.push(encoding.toLowerCase() === "base64"
      ? Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")
      : decodeQuotedPrintable(body));
  }
  return parts.length ? parts.join("\n") : raw;
}

createTcpServer((socket) => {
  let buffer = "", mode = "command", mail = null, authStep = null;
  const reply = (line) => socket.write(line + "\r\n");
  reply("220 mocks.e2e.test ESMTP e2e");
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    while (true) {
      if (mode === "data") {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        const raw = buffer.slice(0, end).replace(/^\.\./gm, ".");
        buffer = buffer.slice(end + 5);
        const subject = /^Subject:\s*(.*)$/mi.exec(raw)?.[1] ?? "";
        state.mails.push({ ...mail, subject, raw, text: decodeMail(raw), receivedAt: new Date().toISOString() });
        mode = "command"; mail = null;
        reply("250 queued");
        continue;
      }
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (authStep) { authStep = authStep === "user" ? "pass" : null; reply(authStep ? "334 UGFzc3dvcmQ6" : "235 ok"); continue; }
      const verb = line.split(" ", 1)[0].toUpperCase();
      if (verb === "EHLO" || verb === "HELO") reply("250-mocks.e2e.test\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SMTPUTF8");
      else if (verb === "AUTH") {
        if (/^AUTH LOGIN$/i.test(line)) { authStep = "user"; reply("334 VXNlcm5hbWU6"); } else reply("235 ok");
      } else if (verb === "MAIL") { mail = { from: /<([^>]*)>/.exec(line)?.[1] ?? "", to: [] }; reply("250 ok"); }
      else if (verb === "RCPT") { mail?.to.push(/<([^>]*)>/.exec(line)?.[1] ?? ""); reply("250 ok"); }
      else if (verb === "DATA") { mode = "data"; reply("354 end with <CRLF>.<CRLF>"); }
      else if (verb === "RSET") { mail = null; reply("250 ok"); }
      else if (verb === "NOOP") reply("250 ok");
      else if (verb === "QUIT") { reply("221 bye"); socket.end(); return; }
      else reply("502 not implemented");
    }
  });
  socket.on("error", () => {});
}).listen(2525, () => console.log("e2e mocks: SMTP sink on :2525"));
