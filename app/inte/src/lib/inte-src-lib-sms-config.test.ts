import assert from "node:assert/strict";
import test from "node:test";
import { readSmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";

const testHmacKey = "unit-test-only-".padEnd(32, "x");
const testToken = "unit-test-only-seven-key";

function validEnv(): Record<string, string | undefined> {
  return {
    SMS_ENABLED: "true",
    SMS_PROVIDER: "seven",
    SMS_ALLOWED_COUNTRIES: "CH,DE,SE",
    SMS_SENDER: "ConfiguredSender",
    SMS_OTP_LENGTH: "6",
    SMS_OTP_TTL_MINUTES: "10",
    SMS_OTP_MAX_ATTEMPTS: "5",
    SMS_RESEND_COOLDOWN_SECONDS: "60",
    SMS_SEND_MAX_PER_DAY: "60",
    SMS_SEND_MAX_PER_PHONE_HOUR: "3",
    SMS_SEND_MAX_PER_DEVICE_HOUR: "3",
    SMS_SEND_MAX_PER_HOUR: "30",
    SMS_REQUEST_TIMEOUT_MS: "10000",
    SMS_OTP_HMAC_SECRET: testHmacKey,
    SMS_SEVEN_API_KEY: testToken
  };
}

test("SMS stays disabled without credentials when not enabled", () => {
  for (const enabled of [undefined, "", "   ", "false", " FALSE "]) {
    assert.deepEqual(readSmsConfig({ SMS_ENABLED: enabled }), { enabled: false });
  }
});

test("SMS rejects invalid enable flags", () => {
  for (const enabled of ["yes", "no", "1", "0", "typo"]) {
    assert.throws(() => readSmsConfig({ SMS_ENABLED: enabled }), /SMS_ENABLED/);
  }
});

test("SMS reads the configured values without replacing the sender", () => {
  const env = validEnv();
  env.SMS_ENABLED = " TRUE ";
  env.SMS_PROVIDER = " SEVEN ";
  env.SMS_SENDER = " DifferentSender ";
  assert.deepEqual(readSmsConfig(env), {
    enabled: true, provider: { name: "seven", apiKey: testToken }, sender: "DifferentSender",
    allowedCountries: ["CH", "DE", "SE"],
    sendMaxPerDay: 60,
    otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
    resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3,
    sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
    otpHmacSecret: testHmacKey
  });
});

test("SMS countries: reads the ENV list and accepts adding IT without code changes", () => {
  for (const [value, expected] of [["CH,DE,SE", ["CH", "DE", "SE"]], [" ch, de, se, it ", ["CH", "DE", "SE", "IT"]]] as const) {
    const sms = readSmsConfig({ ...validEnv(), SMS_ALLOWED_COUNTRIES: value });
    assert.ok(sms.enabled);
    assert.deepEqual(sms.allowedCountries, expected);
  }
});

test("SMS countries: missing, empty, unknown, duplicate and malformed lists fail closed", () => {
  for (const value of [undefined, "", "  ", "CH,,DE", ",CH", "CH,", "CH,CH", "CH,ZZ", "*", "CHE", "CH;DE"]) {
    assert.throws(() => readSmsConfig({ ...validEnv(), SMS_ALLOWED_COUNTRIES: value }), /SMS_ALLOWED_COUNTRIES/);
  }
});

test("SMS requires every configured value when enabled, including sender", () => {
  for (const name of Object.keys(validEnv()).filter((name) => name !== "SMS_ENABLED")) {
    for (const value of [undefined, "", "   "]) {
      const env = validEnv();
      env[name] = value;
      assert.throws(() => readSmsConfig(env), new RegExp(name));
    }
  }
});

test("SMS accepts only code lengths 4 through 6", () => {
  for (const length of ["4", "5", "6"]) {
    const config = readSmsConfig({ ...validEnv(), SMS_OTP_LENGTH: length });
    assert.equal(config.enabled, true);
    if (config.enabled) assert.equal(config.otpLength, Number(length));
  }
  for (const length of ["0", "3", "7", "4.5", "NaN"]) {
    assert.throws(() => readSmsConfig({ ...validEnv(), SMS_OTP_LENGTH: length }), /SMS_OTP_LENGTH/);
  }
});

test("SMS rejects non-positive or unsafe numeric limits", () => {
  const names = ["SMS_OTP_TTL_MINUTES", "SMS_OTP_MAX_ATTEMPTS",
    "SMS_RESEND_COOLDOWN_SECONDS", "SMS_SEND_MAX_PER_PHONE_HOUR",
    "SMS_SEND_MAX_PER_DEVICE_HOUR", "SMS_SEND_MAX_PER_HOUR", "SMS_SEND_MAX_PER_DAY", "SMS_REQUEST_TIMEOUT_MS"];
  for (const name of names) {
    for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "1e3", "9007199254740992"]) {
      assert.throws(() => readSmsConfig({ ...validEnv(), [name]: value }), new RegExp(name));
    }
  }
  assert.throws(() => readSmsConfig({ ...validEnv(), SMS_REQUEST_TIMEOUT_MS: "2147483648" }), /SMS_REQUEST_TIMEOUT_MS/);
});

const smsSecurityBounds = [
  ["SMS_OTP_TTL_MINUTES", "otpTtlMinutes", 1, 15],
  ["SMS_OTP_MAX_ATTEMPTS", "otpMaxAttempts", 1, 10],
  ["SMS_RESEND_COOLDOWN_SECONDS", "resendCooldownSeconds", 10, 3600],
  ["SMS_SEND_MAX_PER_DAY", "sendMaxPerDay", 1, 1000],
  ["SMS_SEND_MAX_PER_PHONE_HOUR", "sendMaxPerPhoneHour", 1, 10],
  ["SMS_SEND_MAX_PER_DEVICE_HOUR", "sendMaxPerDeviceHour", 1, 10],
  ["SMS_SEND_MAX_PER_HOUR", "sendMaxPerHour", 1, 1000],
  ["SMS_REQUEST_TIMEOUT_MS", "requestTimeoutMs", 1000, 30000]
] as const;

test("SMS security: accepts exact numeric boundaries and rejects values outside them", () => {
  for (const [name, field, minimum, maximum] of smsSecurityBounds) {
    for (const value of [minimum, maximum]) {
      const config = readSmsConfig({ ...validEnv(), [name]: String(value) });
      assert.ok(config.enabled);
      if (config.enabled) assert.equal(config[field], value);
    }
    for (const value of [minimum - 1, maximum + 1]) {
      assert.throws(() => readSmsConfig({ ...validEnv(), [name]: String(value) }), new RegExp(name));
    }
  }
  assert.deepEqual(readSmsConfig({ SMS_ENABLED: "false", SMS_OTP_TTL_MINUTES: "999999" }), { enabled: false });
});

test("SMS security: invalid numeric values never disclose configured credentials", () => {
  for (const [name] of smsSecurityBounds) {
    assert.throws(() => readSmsConfig({ ...validEnv(), [name]: testToken }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(name));
      assert.equal(error.message.includes(testToken), false);
      assert.equal(error.message.includes(testHmacKey), false);
      return true;
    });
  }
});

test("SMS rejects unsupported providers", () => {
  assert.throws(() => readSmsConfig({ ...validEnv(), SMS_PROVIDER: "unsupported-provider" }), /SMS_PROVIDER/);
});

test("SMS requires at least 32 bytes for the HMAC key", () => {
  assert.throws(() => readSmsConfig({ ...validEnv(), SMS_OTP_HMAC_SECRET: "x".repeat(31) }), /SMS_OTP_HMAC_SECRET/);
  assert.equal(readSmsConfig({ ...validEnv(), SMS_OTP_HMAC_SECRET: "x".repeat(32) }).enabled, true);
});

test("SMS configuration errors do not expose secret values", () => {
  const env = { ...validEnv(), SMS_PROVIDER: testToken, SMS_OTP_HMAC_SECRET: testHmacKey };
  assert.throws(() => readSmsConfig(env), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(testToken), false);
    assert.equal(error.message.includes(testHmacKey), false);
    return true;
  });
  assert.throws(() => readSmsConfig({ ...validEnv(), SMS_OTP_HMAC_SECRET: "short-test-key" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes("short-test-key"), false);
    return true;
  });
});
