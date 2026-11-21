import assert from "node:assert/strict";
import test from "node:test";
import { createPairingCode, createQrAccessToken, isValidPairingCode, normalizePairingCode, hashPairingCode, qrPairingAlphabet } from "../../../prod/src/lib/prod-src-lib-qr-access.js";
import type { SmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import { createSmsSender, SmsSendError } from "../../../prod/src/lib/prod-src-lib-sms.js";
import type { SevenSmsSettings } from "../../../prod/src/lib/prod-src-lib-sms-provider-seven.js";

const seven: SevenSmsSettings = { name: "seven", apiKey: "logging-test-product-secret" };

const settings: Extract<SmsConfig, { enabled: true }> = {
  enabled: true, provider: seven, sender: "ConfiguredSender",
  allowedCountries: ["CH", "DE", "SE"],
  sendMaxPerDay: 60,
  otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
  resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3,
  sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
  otpHmacSecret: "logging-test-hmac-".padEnd(32, "x")
};
const message = { to: "+41790000000", text: "Logging test OTP NEX7K2", reference: "logging-test-1" };
const recipient = "0041790000000";
const rawCanary = "UNFILTERED_PROVIDER_SECRET";
const accepted = { success: "100", messages: [{ id: "1", success: true, error: null, error_text: null }] };
type Level = "info" | "debug" | "warn" | "error";
type Entry = { level: Level; fields: Record<string, unknown>; text?: string };
function capture(throwAt?: Level) {
  const entries: Entry[] = [];
  const record = (level: Level) => (fields: unknown, text?: string): void => {
    if (level === throwAt) throw new Error("simulated logger failure");
    entries.push({ level, fields: fields as Record<string, unknown>, text });
  };
  const logger = { info: record("info"), debug: record("debug"), warn: record("warn"), error: record("error") } as unknown as NonNullable<Parameters<typeof createSmsSender>[3]>;
  return { entries, logger };
}
function mock(reply: () => Response | Promise<Response>) {
  let calls = 0;
  const transport: typeof fetch = async () => { calls += 1; return reply(); };
  return { transport, count: () => calls };
}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}
function failure(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SmsSendError);
    assert.equal(error.code, code);
    return true;
  };
}
function privateLogs(entries: Entry[]): void {
  assert.ok(entries.length > 0);
  const all = JSON.stringify(entries);
  for (const secret of [message.text, "NEX7K2", seven.apiKey, settings.otpHmacSecret, rawCanary]) {
    assert.equal(all.includes(secret), false);
  }
  for (const entry of entries.filter((entry) => entry.level !== "debug")) {
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes(message.to), false);
    assert.equal(serialized.includes(message.to.slice(1)), false);
    assert.equal(serialized.includes(recipient), false);
    assert.equal("phoneNumber" in entry.fields, false);
  }
}

test("QR regression: generated pairing codes preserve length and alphabet and always contain a digit", () => {
  for (const length of [1, 4, 6, 8, 12]) {
    for (let index = 0; index < 128; index += 1) {
      const code = createPairingCode(length);
      assert.equal(code.length, length);
      assert.match(code, /[2-9]/);
      assert.ok([...code].every((character) => qrPairingAlphabet.includes(character)));
      assert.equal(isValidPairingCode(code, length), true);
      if (length === 1) assert.match(code, /^[2-9]$/);
    }
  }
});

test("QR regression: existing letter-only codes remain valid and normalize and hash unchanged", () => {
  assert.equal(isValidPairingCode("ABCD", 4), true);
  assert.equal(normalizePairingCode(" abcd "), "ABCD");
  assert.equal(hashPairingCode(normalizePairingCode(" abcd ")!), hashPairingCode("ABCD"));
  for (const length of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createPairingCode(length), /positive safe integer/);
  }
});

test("QR regression: access token remains URL-safe and 32 bytes long", () => {
  const value = createQrAccessToken();
  assert.match(value, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(value, "base64url").length, 32);
});

test("SMS logging: accepted dispatch has info events and phone only in debug details", async () => {
  const log = capture();
  const http = mock(() => json(accepted));
  assert.deepEqual(await createSmsSender(settings, "production", http.transport, log.logger).send(message),
    { status: "accepted", reference: message.reference });
  assert.equal(http.count(), 1);
  assert.deepEqual(log.entries.map((entry) => [entry.level, entry.fields.event]), [
    ["info", "guest_sms_send_started"], ["debug", "guest_sms_send_started_detail"],
    ["info", "guest_sms_send_accepted"], ["debug", "guest_sms_send_accepted_detail"]
  ]);
  const result = log.entries.find((entry) => entry.fields.event === "guest_sms_send_accepted")!.fields;
  assert.equal(result.httpStatus, 200);
  assert.equal(result.providerErrorCode, 100);
  for (const entry of log.entries) {
    assert.equal(entry.fields.provider, "seven");
    assert.equal(entry.fields.reference, message.reference);
    assert.ok(typeof entry.fields.durationMs === "number" && entry.fields.durationMs >= 0);
    if (entry.level === "debug") assert.equal(entry.fields.phoneNumber, message.to);
  }
  privateLogs(log.entries);
});

test("SMS logging: HTTP rejection and uncertain server outcome have distinct levels without raw response logging", async () => {
  for (const [status, code, level, event] of [
    [429, "sms_rejected", "warn", "guest_sms_send_rejected"],
    [503, "sms_outcome_unknown", "error", "guest_sms_send_outcome_unknown"]
  ] as const) {
    const log = capture();
    const http = mock(() => json({ detail: `${rawCanary} ${message.text} ${seven.apiKey}` }, status));
    await assert.rejects(createSmsSender(settings, "production", http.transport, log.logger).send(message), failure(code));
    const entry = log.entries.find((entry) => entry.fields.event === event)!;
    assert.equal(entry.level, level);
    assert.equal(entry.fields.reason, code);
    assert.equal(entry.fields.httpStatus, status);
    assert.equal(http.count(), 1);
    privateLogs(log.entries);
  }
});

test("SMS logging: provider rejections record numeric codes and selected status only", async () => {
  for (const body of [
    { success: "305", error_text: rawCanary },
    { success: "100", messages: [{ ...accepted.messages[0], success: false, error_text: rawCanary }] }
  ]) {
    const log = capture();
    const http = mock(() => json(body));
    await assert.rejects(createSmsSender(settings, "production", http.transport, log.logger).send(message), failure("sms_rejected"));
    const entry = log.entries.find((entry) => entry.fields.event === "guest_sms_send_rejected")!;
    assert.equal(entry.level, "warn");
    assert.equal(entry.fields.providerErrorCode, Number(body.success));
    assert.equal(http.count(), 1);
    privateLogs(log.entries);
  }
});

test("SMS logging: malformed replies and arbitrary message fields are sanitized", async () => {
  for (const body of [null, { success: "100", messages: [{
    ...accepted.messages[0], success: `${rawCanary} ${message.text}`
  }] }]) {
    const log = capture();
    const http = mock(() => json(body));
    await assert.rejects(createSmsSender(settings, "production", http.transport, log.logger).send(message), failure("sms_outcome_unknown"));
    const entry = log.entries.find((entry) => entry.fields.event === "guest_sms_send_outcome_unknown")!;
    assert.equal(entry.level, "error");
    assert.equal(http.count(), 1);
    privateLogs(log.entries);
  }
});

test("SMS logging: network errors and timeouts do not leak error content or trigger retries", async () => {
  for (const error of [new Error(`${rawCanary} ${seven.apiKey} ${message.to} ${message.text}`),
    new DOMException(rawCanary, "TimeoutError")]) {
    const log = capture();
    const http = mock(() => { throw error; });
    await assert.rejects(createSmsSender(settings, "production", http.transport, log.logger).send(message), failure("sms_outcome_unknown"));
    assert.equal(log.entries.find((entry) => entry.fields.event === "guest_sms_send_outcome_unknown")!.level, "error");
    assert.equal(http.count(), 1);
    privateLogs(log.entries);
  }
});

test("SMS logging: preflight blocks log reason and level without transport calls", async () => {
  const cases: Array<{ config: SmsConfig; env: "test" | "production"; input: typeof message; code: string; level: Level }> = [
    { config: settings, env: "test", input: message, code: "sms_environment_blocked", level: "warn" },
    { config: { enabled: false }, env: "production", input: message, code: "sms_disabled", level: "warn" },
    { config: { ...settings, sender: "" }, env: "production", input: message, code: "sms_configuration_invalid", level: "error" },
    { config: settings, env: "production", input: { ...message, to: "invalid-phone" }, code: "sms_input_invalid", level: "warn" }
  ];
  for (const item of cases) {
    const log = capture();
    const http = mock(() => json(accepted));
    await assert.rejects(createSmsSender(item.config, item.env, http.transport, log.logger).send(item.input), failure(item.code));
    assert.equal(http.count(), 0);
    assert.equal(log.entries.length, 2);
    assert.equal(log.entries[0]!.level, item.level);
    assert.equal(log.entries[0]!.fields.event, "guest_sms_send_blocked");
    assert.equal(log.entries[0]!.fields.reason, item.code);
    if (item.code === "sms_input_invalid") {
      assert.equal(log.entries[1]!.fields.phoneNumber, undefined);
      assert.equal(JSON.stringify(log.entries).includes("invalid-phone"), false);
    }
    privateLogs(log.entries);
  }
});

test("SMS logging: logger failures never change dispatch result or cause a retry", async () => {
  for (const level of ["info", "debug", "warn", "error"] as const) {
    const log = capture(level);
    const http = mock(() => json(accepted));
    assert.equal((await createSmsSender(settings, "production", http.transport, log.logger).send(message)).status, "accepted");
    assert.equal(http.count(), 1);
    const rejected = mock(() => json({}, level === "warn" ? 429 : 503));
    await assert.rejects(createSmsSender(settings, "production", rejected.transport, log.logger).send(message),
      failure(level === "warn" ? "sms_rejected" : "sms_outcome_unknown"));
    assert.equal(rejected.count(), 1);
  }
});

test("SMS logging: optional logger preserves existing three-argument callers", async () => {
  const http = mock(() => json(accepted));
  assert.equal((await createSmsSender(settings, "debug", http.transport).send(message)).status, "accepted");
  assert.equal(http.count(), 1);
});
