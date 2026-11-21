import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import { requiredSetting } from "../../../prod/src/lib/prod-src-lib-sms-provider.js";

const dir = mkdtempSync(join(tmpdir(), "sms-secret-"));
const file = (name: string, content: string) => { const path = join(dir, name); writeFileSync(path, content); return path; };
test.after(() => rmSync(dir, { recursive: true, force: true }));

const base = (): Record<string, string | undefined> => ({
  SMS_ENABLED: "true", SMS_PROVIDER: "webhook", SMS_ALLOWED_COUNTRIES: "CH", SMS_SENDER: "Test",
  SMS_OTP_LENGTH: "6", SMS_OTP_TTL_MINUTES: "10", SMS_OTP_MAX_ATTEMPTS: "5", SMS_RESEND_COOLDOWN_SECONDS: "60",
  SMS_SEND_MAX_PER_DAY: "60", SMS_SEND_MAX_PER_PHONE_HOUR: "3", SMS_SEND_MAX_PER_DEVICE_HOUR: "3",
  SMS_SEND_MAX_PER_HOUR: "30", SMS_REQUEST_TIMEOUT_MS: "10000", SMS_WEBHOOK_URL: "https://sms.example.com/send"
});

test("Secret files: SMS secrets can come from <NAME>_FILE (trimmed)", () => {
  const sms = readSmsConfig({ ...base(),
    SMS_OTP_HMAC_SECRET_FILE: file("hmac", "file-hmac-secret-".padEnd(40, "x") + "\n"),
    SMS_WEBHOOK_TOKEN_FILE: file("token", "  file-webhook-token-0000  \n") });
  assert.ok(sms.enabled);
  assert.equal(sms.otpHmacSecret, "file-hmac-secret-".padEnd(40, "x"));
  assert.ok(sms.provider.name === "webhook");
  assert.equal(sms.provider.token, "file-webhook-token-0000");
});

test("Secret files: the variable itself wins over <NAME>_FILE", () => {
  assert.equal(requiredSetting({ X: "direct", X_FILE: file("x", "from-file") }, "X"), "direct");
});

test("Secret files: missing, empty or unreadable files fail and never show the content", () => {
  assert.throws(() => requiredSetting({ X_FILE: join(dir, "missing") }, "X"), /X_FILE points to a file that cannot be read/);
  assert.throws(() => requiredSetting({ X_FILE: file("empty", " \n") }, "X"), /X_FILE points to an empty file/);
  assert.throws(() => requiredSetting({}, "X"), /Missing required environment variable: X \(or X_FILE\)/);
  assert.throws(() => readSmsConfig({ ...base(), SMS_OTP_HMAC_SECRET_FILE: file("short", "secret-content-too-short") }),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-content-too-short"));
});
