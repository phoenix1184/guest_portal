import type { CountryCode } from "libphonenumber-js/max";
import { readSmsAllowedCountries } from "./prod-src-lib-sms-phone-policy.js";
import { findSmsProvider, smsProviderNames, type SmsProviderSettings } from "./prod-src-lib-sms-providers.js";
import { requiredSetting } from "./prod-src-lib-sms-provider.js";

export type { SmsProviderSettings } from "./prod-src-lib-sms-providers.js";

export type SmsConfig = { enabled: false } | {
  enabled: true;
  /** Provider-specific settings; `provider.name` is the value of SMS_PROVIDER. */
  provider: SmsProviderSettings;
  sender: string;
  allowedCountries: readonly CountryCode[];
  otpLength: number;
  otpTtlMinutes: number;
  otpMaxAttempts: number;
  resendCooldownSeconds: number;
  sendMaxPerDay: number;
  sendMaxPerPhoneHour: number;
  sendMaxPerDeviceHour: number;
  sendMaxPerHour: number;
  requestTimeoutMs: number;
  otpHmacSecret: string;
};

export function readSmsConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): SmsConfig {
  const enabled = env.SMS_ENABLED?.trim().toLowerCase();
  if (!enabled || enabled === "false") return { enabled: false };
  if (enabled !== "true") {
    throw new Error("SMS_ENABLED must be true or false");
  }

  // Also accepts <NAME>_FILE, e.g. SMS_OTP_HMAC_SECRET_FILE for a Docker secret.
  const required = (name: string): string => requiredSetting(env, name);

  function positiveInteger(name: string, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
    const value = required(name);
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) ||
        parsed < minimum || parsed > maximum) {
      throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
    }
    return parsed;
  }

  const providerName = required("SMS_PROVIDER").toLowerCase();
  const providerDefinition = findSmsProvider(providerName);
  if (!providerDefinition) {
    throw new Error(`Unsupported SMS_PROVIDER (supported: ${smsProviderNames.join(", ")})`);
  }
  const otpLength = positiveInteger("SMS_OTP_LENGTH");
  if (otpLength < 4 || otpLength > 6) {
    throw new Error("SMS_OTP_LENGTH must be between 4 and 6");
  }
  const otpHmacSecret = required("SMS_OTP_HMAC_SECRET");
  if (Buffer.byteLength(otpHmacSecret, "utf8") < 32) {
    throw new Error("SMS_OTP_HMAC_SECRET must contain at least 32 bytes");
  }
  const requestTimeoutMs = positiveInteger("SMS_REQUEST_TIMEOUT_MS", 1000, 30000);

  return {
    enabled: true,
    sender: required("SMS_SENDER"),
    allowedCountries: readSmsAllowedCountries(env.SMS_ALLOWED_COUNTRIES),
    otpLength,
    otpTtlMinutes: positiveInteger("SMS_OTP_TTL_MINUTES", 1, 15),
    otpMaxAttempts: positiveInteger("SMS_OTP_MAX_ATTEMPTS", 1, 10),
    resendCooldownSeconds: positiveInteger("SMS_RESEND_COOLDOWN_SECONDS", 10, 3600),
    sendMaxPerPhoneHour: positiveInteger("SMS_SEND_MAX_PER_PHONE_HOUR", 1, 10),
    sendMaxPerDeviceHour: positiveInteger("SMS_SEND_MAX_PER_DEVICE_HOUR", 1, 10),
    sendMaxPerHour: positiveInteger("SMS_SEND_MAX_PER_HOUR", 1, 1000),
    sendMaxPerDay: positiveInteger("SMS_SEND_MAX_PER_DAY", 1, 1000),
    requestTimeoutMs,
    otpHmacSecret,
    // Provider variables (SMS_<NAME>_*) are read and validated by the adapter itself.
    provider: providerDefinition.readSettings(env)
  };
}
