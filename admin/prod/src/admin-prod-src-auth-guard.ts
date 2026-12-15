import type { FastifyInstance } from "fastify";
import { BlockList, isIP } from "node:net";

function securitySettings() {
  const origin = process.env.ADMIN_PUBLIC_ORIGIN?.trim();
  if (!origin) throw new Error("ADMIN_PUBLIC_ORIGIN is required.");
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) {
    throw new Error("ADMIN_PUBLIC_ORIGIN must be a canonical HTTPS origin.");
  }
  const cidrs = process.env.ADMIN_TRUSTED_PROXY_CIDRS?.split(",").map(value => value.trim());
  if (!cidrs?.length || cidrs.some(value => !value)) {
    throw new Error("ADMIN_TRUSTED_PROXY_CIDRS is required.");
  }
  const trusted = new BlockList();
  for (const cidr of cidrs) {
    const parts = cidr.split("/");
    const address = parts[0];
    const family = isIP(address);
    if (parts.length !== 2 || !family || !/^(0|[1-9][0-9]*)$/.test(parts[1])) {
      throw new Error("Invalid trusted proxy CIDR.");
    }
    const prefix = Number(parts[1]);
    if (prefix > (family === 4 ? 32 : 128)) throw new Error("Invalid CIDR prefix.");
    trusted.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return { origin, trusted };
}

export function registerAdminAuthGuard(app: FastifyInstance): void {
  const mode = process.env.ADMIN_AUTH_MODE?.trim() ?? "trusted-proxy";
  const userHeader = (process.env.ADMIN_AUTH_USER_HEADER?.trim() ?? "x-forwarded-user").toLowerCase();

  if (mode !== "none" && mode !== "trusted-proxy") {
    throw new Error("ADMIN_AUTH_MODE must be none or trusted-proxy.");
  }

  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(userHeader)) {
    throw new Error("ADMIN_AUTH_USER_HEADER must be a valid HTTP header name.");
  }

  if (["authorization", "proxy-authorization", "cookie", "host"].includes(userHeader)) {
    throw new Error("ADMIN_AUTH_USER_HEADER must be an identity header, not a credential or routing header.");
  }

  if (mode === "none") {
    app.log.warn({ event: "admin_auth_disabled" }, "Admin application authentication guard is disabled; access control remains the responsibility of the deployment.");
  }

  const settings = mode === "trusted-proxy" ? securitySettings() : null;

  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.raw.url?.split("?", 1)[0];
    if (request.method === "GET" && pathname === "/healthz") return;
    // Read API (admin-prod-src-read-api.ts) authenticates itself with its own bearer token.
    if (request.method === "GET" && pathname?.startsWith("/api/read/")) return;
    // QR display page (admin-prod-src-qr-display.ts): secret in the path, day guests only, own checks.
    if (pathname?.startsWith("/qr-display/")) return;
    if (mode === "none") return;
    let peer = request.raw.socket.remoteAddress ?? "";
    if (peer.startsWith("::ffff:") && isIP(peer.slice(7)) === 4) peer = peer.slice(7);
    const family = isIP(peer);
    if (!settings || !family || !settings.trusted.check(peer, family === 4 ? "ipv4" : "ipv6")) {
      return reply.code(403).send({ error: "Untrusted proxy." });
    }

    const value = request.headers[userHeader];
    const occurrences = request.raw.rawHeaders.filter((_, index) => index % 2 === 0 && request.raw.rawHeaders[index].toLowerCase() === userHeader).length;
    if (typeof value !== "string" || !value.trim() || value.length > 256 ||
        /[\x00-\x1f\x7f,]/.test(value) || occurrences !== 1) {
      return reply.code(401).send({ error: "Authentication required." });
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const originOccurrences = request.raw.rawHeaders.filter((_, index) =>
        index % 2 === 0 && request.raw.rawHeaders[index].toLowerCase() === "origin").length;
      if (request.headers.origin !== settings.origin || originOccurrences !== 1 ||
          request.headers["sec-fetch-site"] !== undefined && request.headers["sec-fetch-site"] !== "same-origin") {
        return reply.code(403).send({ error: "Invalid admin action origin." });
      }
      const mediaType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        return reply.code(415).send({ error: "JSON content type required." });
      }
    }
  });
}
