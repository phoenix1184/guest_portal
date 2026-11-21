import assert from "node:assert/strict";
import test from "node:test";
import { createSmsSender, SmsSendError } from "../../../prod/src/lib/prod-src-lib-sms.js";
import { readSmsConfig, type SmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import type { SevenSmsSettings } from "../../../prod/src/lib/prod-src-lib-sms-provider-seven.js";

const apiKey = "unit-test-seven-key-0000";
const seven: SevenSmsSettings = { name: "seven", apiKey };
const settings: Extract<SmsConfig, { enabled: true }> = {
  enabled: true, provider: seven, sender: "SevenTest",
  allowedCountries: ["CH"], sendMaxPerDay: 60, otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
  resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3, sendMaxPerDeviceHour: 3, sendMaxPerHour: 30,
  requestTimeoutMs: 10000, otpHmacSecret: "unit-test-seven-".padEnd(32, "x")
};
const message = { to: "+41791234567", text: "Your code 482739", reference: "ec549989-3597-4c3c-a1e0-314454b5d77e" };
const ok = { success: "100", messages: [{ id: "1", success: true, error: null, error_text: null }] };

function mock(status: number, reply: unknown) {
  const calls: Array<{ url: string; options: RequestInit | undefined }> = [];
  const transport: typeof fetch = async (input, options) => {
    calls.push({ url: String(input), options });
    return new Response(JSON.stringify(reply), { status });
  };
  return { calls, transport };
}
const errorCode = (code: string) => (error: unknown) => {
  assert.ok(error instanceof SmsSendError); assert.equal(error.code, code); return true;
};

test("SMS seven config: reads the API key and fails without it", () => {
  const env = {
    SMS_ENABLED: "true", SMS_PROVIDER: "seven", SMS_ALLOWED_COUNTRIES: "CH", SMS_SENDER: "Test",
    SMS_OTP_LENGTH: "6", SMS_OTP_TTL_MINUTES: "10", SMS_OTP_MAX_ATTEMPTS: "5",
    SMS_RESEND_COOLDOWN_SECONDS: "60", SMS_SEND_MAX_PER_DAY: "60", SMS_SEND_MAX_PER_PHONE_HOUR: "3",
    SMS_SEND_MAX_PER_DEVICE_HOUR: "3", SMS_SEND_MAX_PER_HOUR: "30", SMS_REQUEST_TIMEOUT_MS: "10000",
    SMS_OTP_HMAC_SECRET: "unit-test-seven-".padEnd(32, "x")
  };
  const sms = readSmsConfig({ ...env, SMS_SEVEN_API_KEY: apiKey });
  assert.ok(sms.enabled);
  assert.deepEqual(sms.provider, seven);
  assert.throws(() => readSmsConfig(env), /SMS_SEVEN_API_KEY/);
});

test("SMS seven sends a JSON request to the fixed endpoint with the key in X-Api-Key", async () => {
  const http = mock(200, ok);
  const result = await createSmsSender(settings, "production", http.transport).send(message);
  assert.deepEqual(result, { status: "accepted", reference: message.reference });
  const { url, options } = http.calls[0]!;
  assert.equal(url, "https://gateway.seven.io/api/sms");
  assert.equal(options?.method, "POST");
  assert.equal(options?.redirect, "error");
  assert.equal(new Headers(options?.headers).get("x-api-key"), apiKey);
  const body = String(options?.body);
  assert.equal(body.includes(apiKey), false);
  assert.deepEqual(JSON.parse(body), {
    to: message.to, text: message.text, from: "SevenTest", foreign_id: message.reference
  });
});

test("SMS seven maps provider answers to accepted, rejected and unknown", async () => {
  const cases: Array<[number, unknown, string | null]> = [
    [200, ok, null],
    [200, { success: "202", messages: [] }, "sms_rejected"],
    [200, { success: "500" }, "sms_rejected"],
    [200, { success: "900" }, "sms_rejected"],
    [200, { success: "100", messages: [{ success: false }] }, "sms_rejected"],
    [401, { success: "900" }, "sms_rejected"],
    [403, {}, "sms_rejected"],
    [200, { success: "600" }, "sms_outcome_unknown"],
    [200, { success: "101", messages: [] }, "sms_outcome_unknown"],
    [200, {}, "sms_outcome_unknown"],
    [200, { success: "100", messages: [] }, "sms_outcome_unknown"],
    [500, {}, "sms_outcome_unknown"]
  ];
  for (const [status, reply, expected] of cases) {
    const sending = createSmsSender(settings, "production", mock(status, reply).transport).send(message);
    if (expected === null) assert.deepEqual(await sending, { status: "accepted", reference: message.reference });
    else await assert.rejects(sending, errorCode(expected));
  }
});

test("SMS seven network errors are uncertain, never retried and never leak the key", async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls += 1; throw new TypeError(`fetch failed ${apiKey}`); };
  await assert.rejects(createSmsSender(settings, "production", transport).send(message), (error: unknown) => {
    assert.ok(error instanceof SmsSendError);
    assert.equal(error.code, "sms_outcome_unknown");
    assert.equal(error.message.includes(apiKey), false);
    return true;
  });
  assert.equal(calls, 1);
});

test("SMS seven with invalid settings fails closed before any request", async () => {
  for (const provider of [{ ...seven, apiKey: " " }, { ...seven, name: "nope" }]) {
    const http = mock(200, ok);
    const broken = { ...settings, provider } as unknown as typeof settings;
    await assert.rejects(createSmsSender(broken, "production", http.transport).send(message), errorCode("sms_configuration_invalid"));
    assert.equal(http.calls.length, 0);
  }
});
