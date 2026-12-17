import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { parseIpv4Cidr } from "./lib/prod-src-lib-guest-network.js";
import { readSmsConfig } from "./lib/prod-src-lib-sms-config.js";
import {
  assertTestModeContract,
  readAppEnv
} from "./lib/prod-src-lib-app-mode.js";

/** Value of <NAME>_FILE (Docker/Compose secrets); errors name the variable, never the content. */
function readSecretFile(name: string): string | undefined {
  const path = process.env[`${name}_FILE`]?.trim();
  if (!path) return undefined;
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`Environment variable ${name}_FILE points to a file that cannot be read`);
  }
  if (!value) throw new Error(`Environment variable ${name}_FILE points to an empty file`);
  return value;
}

function readRequired(name: string): string {
  const value = process.env[name];

  if (value && value.trim()) {
    return value.trim();
  }

  const fromFile = readSecretFile(name);
  if (fromFile !== undefined) return fromFile;

  throw new Error(`Missing required environment variable: ${name} (or ${name}_FILE)`);
}

function readOptional(name: string, fallback: string): string {
  const value = process.env[name];

  if (!value || !value.trim()) {
    return readSecretFile(name) ?? fallback;
  }

  return value.trim();
}

function readAdminUrl(): string {
  return parseAdminUrl(readOptional("GUEST_ADMIN_PUBLIC_URL", ""));
}

/** Validates GUEST_ADMIN_PUBLIC_URL: absolute https URL (http only for localhost), no credentials/query/fragment. */
export function parseAdminUrl(value: string): string {
  if (!value) return "";
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("GUEST_ADMIN_PUBLIC_URL must be an absolute URL"); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("GUEST_ADMIN_PUBLIC_URL must be an https URL without credentials, query or fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function readNumber(name: string, fallback: number): number {
  const value = process.env[name];

  if (!value || !value.trim()) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${name} must be a number`);
  }

  return parsed;
}

function readNonNegativeInteger(
  name: string,
  fallback: number
): number {
  const value = process.env[name];

  if (!value || !value.trim()) {
    return fallback;
  }

  const normalized = value.trim();

  if (!/^\d+$/.test(normalized)) {
    throw new Error(
      `Environment variable ${name} must be a non-negative integer`
    );
  }

  const parsed = Number(normalized);

  if (!Number.isSafeInteger(parsed)) {
    throw new Error(
      `Environment variable ${name} must be a safe integer`
    );
  }

  return parsed;
}

function readPositiveSafeInteger(
  name: string,
  fallback: number
): number {
  const value = process.env[name];

  if (!value || !value.trim()) {
    return fallback;
  }

  const normalized = value.trim();

  if (!/^\d+$/.test(normalized)) {
    throw new Error(
      `Environment variable ${name} must be a positive safe integer`
    );
  }

  const parsed = Number(normalized);

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(
      `Environment variable ${name} must be a positive safe integer`
    );
  }

  return parsed;
}

function readBoundedPositiveInteger(name: string, fallback: number, maximum: number): number {
  const value = readPositiveSafeInteger(name, fallback);
  if (value > maximum) {
    throw new Error(`Environment variable ${name} exceeds its supported maximum`);
  }
  return value;
}

function readTrustedProxyCidrs(): string[] | false {
  if (!readBoolean("APP_TRUST_PROXY", false)) return false;
  const value = readRequired("APP_TRUSTED_PROXY_CIDRS");
  const entries = value.split(",").map(entry => entry.trim());
  if (entries.length > 32 || entries.some(entry => {
    const [address, prefix, ...extra] = entry.split("/");
    const family = isIP(address);
    return !family || extra.length !== 0 || prefix === undefined ||
      !/^(0|[1-9][0-9]*)$/.test(prefix) ||
      Number(prefix) > (family === 4 ? 32 : 128);
  })) {
    throw new Error("APP_TRUSTED_PROXY_CIDRS must contain at most 32 valid IP CIDRs");
  }
  return entries;
}

function readGuestNetworkCidr(
  name: string,
  fallback: string
): string {
  const value = readOptional(name, fallback);

  try {
    parseIpv4Cidr(value);
  } catch {
    throw new Error(
      `Environment variable ${name} must be a valid IPv4 CIDR`
    );
  }

  return value;
}

function readBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name];

  if (!value || !value.trim()) {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();

  if (["true", "1", "yes"].includes(normalized)) {
    return true;
  }

  if (["false", "0", "no"].includes(normalized)) {
    return false;
  }

  throw new Error(`Environment variable ${name} must be a boolean`);
}

function readLogLevel(): "debug" | "info" | "warn" | "error" {
  const level = readOptional("LOG_LEVEL", "info").toLowerCase();

  if (
    level !== "debug" &&
    level !== "info" &&
    level !== "warn" &&
    level !== "error"
  ) {
    throw new Error(
      "LOG_LEVEL must be one of: debug, info, warn, error"
    );
  }

  return level;
}

function readEncryptionKey(): string {
  const key = readRequired("HOTSPOT_CREDENTIAL_ENCRYPTION_KEY");

  if (!/^[a-fA-F0-9]{64}$/.test(key)) {
    throw new Error(
      "HOTSPOT_CREDENTIAL_ENCRYPTION_KEY must contain exactly 64 hex characters"
    );
  }

  return key;
}

const appEnv = readAppEnv();

if (appEnv === "test") {
  assertTestModeContract();
}

const dbUser = readRequired("POSTGRES_USER");

export const config = {
  appEnv,
  trustedProxyCidrs: readTrustedProxyCidrs(),
  sms: readSmsConfig(),
  port: readNumber("PORT", 3000),
  locale: readOptional("DEFAULT_LOCALE", "en-GB"),
  logLevel: readLogLevel(),

  guestWifiSsid: readRequired("GUEST_WIFI_SSID"),

  publicBaseUrl: readRequired("PUBLIC_BASE_URL"),
  verifyPublicBaseUrl: readRequired("VERIFY_PUBLIC_BASE_URL"),

  db: {
    host: readRequired("POSTGRES_HOST"),
    port: readNumber("POSTGRES_PORT", 5432),
    name: readRequired("POSTGRES_DB"),
    user: dbUser,
    password:
      appEnv === "test"
        ? ""
        : readRequired("POSTGRES_PASSWORD")
  },

  otp: {
    length: (() => {
      const length = readBoundedPositiveInteger("EMAIL_OTP_LENGTH", 6, 6);
      if (length < 4) {
        throw new Error("Environment variable EMAIL_OTP_LENGTH must be between 4 and 6");
      }
      return length;
    })(),
    ttlMinutes: readBoundedPositiveInteger("OTP_TTL_MINUTES", 10, 15)
  },

  emailSend: {
    maxPerHour: readBoundedPositiveInteger("EMAIL_SEND_MAX_PER_HOUR", 100, 2147483647),
    maxPerDay: readBoundedPositiveInteger("EMAIL_SEND_MAX_PER_DAY", 500, 2147483647)
  },

  access: {
    verifiedActivationTtlMinutes: readBoundedPositiveInteger(
      "VERIFIED_ACTIVATION_TTL_MINUTES", 60, 1440
    ),
    maxDevicesPerAccess: readNonNegativeInteger(
      "MAX_DEVICES_PER_ACCESS",
      0
    )
  },

  // Hide a disabled method completely (false) or keep its tab with a "disabled" badge (true).
  ui: {
    smsShowWhenDisabled: readBoolean("SMS_SHOW_WHEN_DISABLED", true),
    qrShowWhenDisabled: readBoolean("QR_SHOW_WHEN_DISABLED", true)
  },

  qr: {
    enabled: readBoolean("QR_ENABLED", true),
    tokenTtlMinutes: readBoundedPositiveInteger(
      "QR_TOKEN_TTL_MINUTES",
      15, 1440
    ),
    pairingTtlMinutes: readBoundedPositiveInteger(
      "QR_PAIRING_TTL_MINUTES",
      2, 15
    ),
    pairingMaxAttempts: (() => {
      const pairingMaxAttempts = readNonNegativeInteger(
        "QR_PAIRING_MAX_ATTEMPTS",
        5
      );

      if (pairingMaxAttempts > 10) {
        throw new Error("Environment variable QR_PAIRING_MAX_ATTEMPTS must not exceed 10");
      }
      if (appEnv === "production" && pairingMaxAttempts === 0) {
        throw new Error(
          "Environment variable QR_PAIRING_MAX_ATTEMPTS must be greater than 0 in production"
        );
      }

      return pairingMaxAttempts;
    })(),
    pairingCodeLength: (() => {
      const length = readBoundedPositiveInteger("QR_OTP_LENGTH", 6, 6);
      if (length < 4) {
        throw new Error("Environment variable QR_OTP_LENGTH must be between 4 and 6");
      }
      return length;
    })(),
    guestNetworkCidr: readGuestNetworkCidr(
      "GUEST_NETWORK_CIDR",
      "192.168.10.0/24"
    )
  },

  smtp: {
    host: readRequired("SMTP_HOST"),
    port: readNumber("SMTP_PORT", 587),
    secure: readBoolean("SMTP_SECURE", false),
    starttls: readBoolean("SMTP_STARTTLS", true),
    user: readRequired("SMTP_USER"),
    pass: readRequired("SMTP_PASS"),
    from: readRequired("SMTP_FROM")
  },

  mikrotik: {
    baseUrl: readRequired("MIKROTIK_BASE_URL"),
    username: readRequired("MIKROTIK_USERNAME"),
    password: readRequired("MIKROTIK_PASSWORD"),
    hotspotProfile: readOptional(
      "MIKROTIK_HOTSPOT_PROFILE",
      "default"
    ),
    verifyTls: readBoolean("MIKROTIK_VERIFY_TLS", false)
  },

  security: {
    hotspotCredentialEncryptionKey: readEncryptionKey()
  },

  gotify: {
    url: readOptional("GOTIFY_URL", ""),
    token: readOptional("GOTIFY_TOKEN", ""),
    // Base URL of the admin UI (internal/VPN only). When set, notifications about a 30-day
    // request link to the approval page. The link only opens the page; it approves nothing.
    adminUrl: readAdminUrl()
  }
};

if (config.qr.pairingTtlMinutes > config.qr.tokenTtlMinutes) {
  throw new Error(
    "QR_PAIRING_TTL_MINUTES must not exceed QR_TOKEN_TTL_MINUTES"
  );
}