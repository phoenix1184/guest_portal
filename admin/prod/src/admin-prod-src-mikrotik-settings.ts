import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { X509Certificate } from "node:crypto";

export type AdminMikrotikSettings = {
  baseUrl: string;
  username: string;
  password: string;
  ssl: boolean;
  allowSelfSigned: boolean;
  tlsInsecure: boolean;
  caFile: string;
  caPem?: string;
  timeoutMs: number;
};

function booleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("INVALID_MIKROTIK_BOOLEAN");
}

// Internal server configuration, never an API response or log payload.
// Reading is explicit; importing the module never reads ENV, files or network state.
export function readAdminMikrotikSettings(env: NodeJS.ProcessEnv = process.env): AdminMikrotikSettings | null {
  const keys = ["MIKROTIK_BASE_URL", "MIKROTIK_USERNAME", "MIKROTIK_PASSWORD"];
  if (!keys.some(key => Boolean(env[key]?.trim()))) return null;
  try {
    const baseUrl = env.MIKROTIK_BASE_URL?.trim();
    const username = env.MIKROTIK_USERNAME?.trim();
    const password = env.MIKROTIK_PASSWORD?.trim();
    if (!baseUrl || !username || !password || baseUrl.length > 2048 ||
        username.length > 256 || password.length > 4096) throw new Error("INVALID_MIKROTIK_CREDENTIALS");
    const ssl = booleanEnv(env, "MIKROTIK_SSL", true);
    const allowSelfSigned = booleanEnv(env, "MIKROTIK_ALLOW_SELF_SIGNED", false);
    const tlsInsecure = booleanEnv(env, "MIKROTIK_TLS_INSECURE", false);
    const caFile = env.MIKROTIK_CA_FILE?.trim() ?? "";
    const url = new URL(baseUrl);
    if (url.protocol !== (ssl ? "https:" : "http:") || !url.hostname ||
        url.username || url.password || url.search || url.hash ||
        url.pathname.replace(/\/+$/, "") !== "/rest") throw new Error("INVALID_MIKROTIK_ENDPOINT");
    if (!ssl && (allowSelfSigned || tlsInsecure || caFile)) throw new Error("TLS_OPTIONS_WITH_HTTP");
    if (tlsInsecure && (allowSelfSigned || caFile)) throw new Error("CONFLICTING_MIKROTIK_TLS_OPTIONS");
    if (allowSelfSigned !== Boolean(caFile)) throw new Error("INCOMPLETE_MIKROTIK_CA_CONFIGURATION");
    if (env.MIKROTIK_VERIFY_TLS !== undefined) {
      const legacyVerify = booleanEnv(env, "MIKROTIK_VERIFY_TLS", true);
      if (ssl && legacyVerify === tlsInsecure) throw new Error("CONFLICTING_LEGACY_MIKROTIK_TLS_OPTION");
    }
    let caPem: string | undefined;
    if (caFile) {
      if (!isAbsolute(caFile)) throw new Error("INVALID_MIKROTIK_CA_PATH");
      const info = statSync(caFile);
      if (!info.isFile() || info.size < 1 || info.size > 262144) throw new Error("INVALID_MIKROTIK_CA_SIZE");
      caPem = readFileSync(caFile, "utf8");
      if (Buffer.byteLength(caPem, "utf8") > 262144 || /PRIVATE KEY/.test(caPem)) throw new Error("INVALID_MIKROTIK_CA_CONTENT");
      const certificates = caPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!certificates?.length || caPem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "").trim()) {
        throw new Error("INVALID_MIKROTIK_CA_CONTENT");
      }
      for (const certificate of certificates) new X509Certificate(certificate);
    }
    return { baseUrl: url.toString().replace(/\/+$/, ""), username, password,
      ssl, allowSelfSigned, tlsInsecure, caFile, timeoutMs: 15000,
      ...(caPem === undefined ? {} : { caPem }) };
  } catch {
    throw new Error("ADMIN_MIKROTIK_CONFIGURATION_INVALID");
  }
}

export function adminMikrotikWarning(settings: AdminMikrotikSettings): string | null {
  if (!settings.ssl) return "MikroTik API uses HTTP: router credentials and requests are not transport-encrypted.";
  if (settings.tlsInsecure) return "MIKROTIK_TLS_INSECURE=true: MikroTik HTTPS server identity and certificate validity are NOT verified.";
  return null;
}
