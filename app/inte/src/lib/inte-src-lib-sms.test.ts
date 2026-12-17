import assert from "node:assert/strict";
import test from "node:test";
import type { SmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import { createSmsSender, SmsSendError } from "../../../prod/src/lib/prod-src-lib-sms.js";
import type { SevenSmsSettings } from "../../../prod/src/lib/prod-src-lib-sms-provider-seven.js";

const seven: SevenSmsSettings = { name: "seven", apiKey: "unit-test-only-token" };

const settings: Extract<SmsConfig, { enabled: true }> = {
  enabled: true, provider: seven, sender: "ConfiguredSender",
  allowedCountries: ["CH", "DE", "SE"],
  sendMaxPerDay: 60,
  otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
  resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3,
  sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
  otpHmacSecret: "unit-test-only-".padEnd(32, "x")
};
const message = { to: "+41790000000", text: "Unit test code NEX7K2", reference: "unit-test-1" };
const accepted = { success: "100", messages: [{ id: "1", success: true, error: null, error_text: null }] };
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}
function mock(reply: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; options: RequestInit | undefined }> = [];
  const transport: typeof fetch = async (input, options) => {
    calls.push({ url: String(input), options });
    return reply();
  };
  return { calls, transport };
}
function errorCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SmsSendError);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    return true;
  };
}

test("SMS test mode blocks even an injected transport", async () => {
  const http = mock(() => json(accepted));
  await assert.rejects(createSmsSender(settings, "test", http.transport).send(message), errorCode("sms_environment_blocked"));
  assert.equal(http.calls.length, 0);
});

test("SMS disabled mode never calls the transport", async () => {
  const http = mock(() => json(accepted));
  await assert.rejects(createSmsSender({ enabled: false }, "production", http.transport).send(message), errorCode("sms_disabled"));
  assert.equal(http.calls.length, 0);
});

test("SMS uses configured sender and API key header with a single JSON request", async () => {
  const http = mock(() => json(accepted));
  const result = await createSmsSender(settings, "production", http.transport).send(message);
  assert.deepEqual(result, { status: "accepted", reference: message.reference });
  assert.equal(http.calls.length, 1);
  const { url, options } = http.calls[0]!;
  assert.equal(url, "https://gateway.seven.io/api/sms");
  assert.equal(options?.method, "POST");
  assert.equal(options?.redirect, "error");
  assert.ok(options?.signal instanceof AbortSignal);
  const headers = new Headers(options?.headers);
  assert.equal(headers.get("X-Api-Key"), seven.apiKey);
  assert.equal(headers.get("content-type"), "application/json");
  const body = String(options?.body);
  assert.equal(body.includes(seven.apiKey), false);
  assert.equal(body.includes(settings.otpHmacSecret), false);
  assert.deepEqual(JSON.parse(body), {
    to: "+41790000000", text: message.text, from: settings.sender, foreign_id: "unit-test-1"
  });
});

test("SMS adapter policy: blocked countries and invalid national numbers never reach transport", async () => {
  for (const to of ["+33612345678", "+12025550123", "+80012345678", "+4179123456", "+417912345678", "+467012345678"]) {
    const http = mock(() => json(accepted));
    await assert.rejects(createSmsSender(settings, "production", http.transport).send({ ...message, to }), errorCode("sms_input_invalid"));
    assert.equal(http.calls.length, 0);
  }
});

test("SMS adapter policy: missing or empty country configuration fails closed", async () => {
  for (const allowedCountries of [undefined, []]) {
    const http = mock(() => json(accepted));
    const invalid = { ...settings, allowedCountries } as unknown as SmsConfig;
    await assert.rejects(createSmsSender(invalid, "production", http.transport).send(message), errorCode("sms_configuration_invalid"));
    assert.equal(http.calls.length, 0);
  }
});

test("SMS adapter policy: additional countries work when explicitly configured", async () => {
  for (const [country, to] of [["IT", "+393351234567"], ["FR", "+33612345678"], ["JP", "+819012345678"]] as const) {
    const http = mock(() => json(accepted));
    const result = await createSmsSender({ ...settings, allowedCountries: [country] }, "production", http.transport).send({ ...message, to });
    assert.equal(result.status, "accepted");
    assert.equal(http.calls.length, 1);
    assert.equal(JSON.parse(String(http.calls[0]?.options?.body)).to, to);
  }
});

test("SMS has no fallback sender and rejects invalid transport configuration", async () => {
  for (const override of [{ sender: "" }, { sender: "   " }, { provider: { ...seven, apiKey: "" } },
    { requestTimeoutMs: 0 }, { requestTimeoutMs: 1.5 }, { requestTimeoutMs: 2147483648 }]) {
    const http = mock(() => json(accepted));
    await assert.rejects(createSmsSender({ ...settings, ...override }, "production", http.transport).send(message), errorCode("sms_configuration_invalid"));
    assert.equal(http.calls.length, 0);
  }
});

test("SMS rejects invalid recipient, text or reference before transport", async () => {
  for (const override of [{ to: "0790000000" }, { to: "+012345678" },
    { text: "   " }, { reference: "" }, { reference: "invalid reference" }]) {
    const http = mock(() => json(accepted));
    await assert.rejects(createSmsSender(settings, "production", http.transport).send({ ...message, ...override }), errorCode("sms_input_invalid"));
    assert.equal(http.calls.length, 0);
  }
});

test("SMS distinguishes HTTP rejection from an uncertain server outcome without retry", async () => {
  for (const [status, code] of [[400, "sms_rejected"], [401, "sms_rejected"],
    [429, "sms_rejected"], [503, "sms_outcome_unknown"]] as const) {
    const http = mock(() => json({ detail: message.text }, status));
    await assert.rejects(createSmsSender(settings, "production", http.transport).send(message), errorCode(code));
    assert.equal(http.calls.length, 1);
  }
});

test("SMS rejects provider-level rejection even with HTTP 200", async () => {
  for (const reply of [{ success: "305" }, { success: "100", messages: [{ ...accepted.messages[0], success: false }] }]) {
    const http = mock(() => json(reply));
    await assert.rejects(createSmsSender(settings, "production", http.transport).send(message), errorCode("sms_rejected"));
    assert.equal(http.calls.length, 1);
  }
});

test("SMS does not accept malformed or ambiguous replies", async () => {
  const replies: unknown[] = [null, {}, { success: "abc" }, { success: "100", messages: [] },
    { success: "100", messages: [accepted.messages[0], accepted.messages[0]] },
    { success: "100", messages: [{ ...accepted.messages[0], success: "true" }] }, { success: "101", messages: [] }];
  for (const reply of replies) {
    const http = mock(() => json(reply));
    await assert.rejects(createSmsSender(settings, "production", http.transport).send(message), errorCode("sms_outcome_unknown"));
    assert.equal(http.calls.length, 1);
  }
  const http = mock(() => new Response("not-json"));
  await assert.rejects(createSmsSender(settings, "production", http.transport).send(message), errorCode("sms_outcome_unknown"));
  assert.equal(http.calls.length, 1);
});

test("SMS hides transport errors and never retries network failures or timeouts", async () => {
  for (const failure of [new Error(`${seven.apiKey} ${message.to} ${message.text}`),
    new DOMException("simulated timeout", "TimeoutError")]) {
    const http = mock(() => { throw failure; });
    await assert.rejects(createSmsSender(settings, "production", http.transport).send(message), (error: unknown) => {
      errorCode("sms_outcome_unknown")(error);
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(seven.apiKey), false);
      assert.equal(error.message.includes(message.to), false);
      assert.equal(error.message.includes(message.text), false);
      assert.equal("cause" in error, false);
      return true;
    });
    assert.equal(http.calls.length, 1);
  }
});
