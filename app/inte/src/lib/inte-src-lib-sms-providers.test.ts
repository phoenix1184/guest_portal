import assert from "node:assert/strict";
import test from "node:test";
import type { SmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import { readSmsConfig } from "../../../prod/src/lib/prod-src-lib-sms-config.js";
import { createSmsSender, SmsSendError } from "../../../prod/src/lib/prod-src-lib-sms.js";
import { findSmsProvider, smsProviderNames } from "../../../prod/src/lib/prod-src-lib-sms-providers.js";
import type { WebhookSmsSettings } from "../../../prod/src/lib/prod-src-lib-sms-provider-webhook.js";

const webhookToken = "unit-test-webhook-token-0000";
const webhook: WebhookSmsSettings = {
  name: "webhook", url: "https://sms-bridge.example.com/send", token: webhookToken, allowHttp: false
};
const settings: Extract<SmsConfig, { enabled: true }> = {
  enabled: true, provider: webhook, sender: "WebhookTest",
  allowedCountries: ["CH"], sendMaxPerDay: 60,
  otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
  resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3,
  sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
  otpHmacSecret: "unit-test-webhook-".padEnd(32, "x")
};
const message = { to: "+41791234567", text: "Your code 482739", reference: "ec549989-3597-4c3c-a1e0-314454b5d77e" };

function baseEnv(): Record<string, string | undefined> {
  return {
    SMS_ENABLED: "true", SMS_PROVIDER: "webhook", SMS_ALLOWED_COUNTRIES: "CH", SMS_SENDER: "Test",
    SMS_OTP_LENGTH: "6", SMS_OTP_TTL_MINUTES: "10", SMS_OTP_MAX_ATTEMPTS: "5",
    SMS_RESEND_COOLDOWN_SECONDS: "60", SMS_SEND_MAX_PER_DAY: "60", SMS_SEND_MAX_PER_PHONE_HOUR: "3",
    SMS_SEND_MAX_PER_DEVICE_HOUR: "3", SMS_SEND_MAX_PER_HOUR: "30", SMS_REQUEST_TIMEOUT_MS: "10000",
    SMS_OTP_HMAC_SECRET: "unit-test-webhook-".padEnd(32, "x"),
    SMS_WEBHOOK_URL: "https://sms-bridge.example.com/send", SMS_WEBHOOK_TOKEN: webhookToken
  };
}
function mock(status: number, reply: unknown = {}) {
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

test("SMS providers: registry names are unique, lowercase and match their settings", () => {
  assert.deepEqual([...smsProviderNames].sort(), ["seven", "webhook"]);
  assert.equal(new Set(smsProviderNames).size, smsProviderNames.length);
  for (const name of smsProviderNames) {
    assert.match(name, /^[a-z0-9]{1,32}$/);
    const definition = findSmsProvider(name);
    assert.ok(definition);
    assert.equal(definition.name, name);
    assert.equal(typeof definition.readSettings, "function");
    assert.equal(typeof definition.create, "function");
  }
  assert.equal(findSmsProvider("unknown"), undefined);
  assert.equal(findSmsProvider(undefined), undefined);
});

test("SMS providers: unsupported provider lists the supported names without echoing the value", () => {
  assert.throws(() => readSmsConfig({ ...baseEnv(), SMS_PROVIDER: "secret-looking-value" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /SMS_PROVIDER/);
    assert.match(error.message, /webhook, seven/);
    assert.equal(error.message.includes("secret-looking-value"), false);
    return true;
  });
});

test("SMS webhook config: reads URL and token, defaults to https only", () => {
  const sms = readSmsConfig(baseEnv());
  assert.ok(sms.enabled);
  assert.deepEqual(sms.provider, webhook);
});

test("SMS webhook config: http only with explicit opt-in; credentials, fragments and short tokens fail", () => {
  assert.throws(() => readSmsConfig({ ...baseEnv(), SMS_WEBHOOK_URL: "http://sms-bridge:8080/send" }), /SMS_WEBHOOK_URL/);
  const internal = readSmsConfig({ ...baseEnv(), SMS_WEBHOOK_URL: "http://sms-bridge:8080/send", SMS_WEBHOOK_ALLOW_HTTP: "true" });
  assert.ok(internal.enabled && internal.provider.name === "webhook" && internal.provider.allowHttp);
  for (const url of ["ftp://x.example.com", "not a url", "https://user:pw@x.example.com/", "https://x.example.com/#frag"]) {
    assert.throws(() => readSmsConfig({ ...baseEnv(), SMS_WEBHOOK_URL: url }), /SMS_WEBHOOK_URL/);
  }
  assert.throws(() => readSmsConfig({ ...baseEnv(), SMS_WEBHOOK_ALLOW_HTTP: "yes" }), /SMS_WEBHOOK_ALLOW_HTTP/);
  assert.throws(() => readSmsConfig({ ...baseEnv(), SMS_WEBHOOK_TOKEN: "short" }), /SMS_WEBHOOK_TOKEN/);
  for (const name of ["SMS_WEBHOOK_URL", "SMS_WEBHOOK_TOKEN"]) {
    assert.throws(() => readSmsConfig({ ...baseEnv(), [name]: undefined }), new RegExp(name));
  }
});

test("SMS webhook config errors never contain the URL credentials or the token", () => {
  for (const env of [{ SMS_WEBHOOK_URL: "https://user:topsecret@x.example.com/" }, { SMS_WEBHOOK_TOKEN: "tooshorttoken" }]) {
    assert.throws(() => readSmsConfig({ ...baseEnv(), ...env }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes("topsecret"), false);
      assert.equal(error.message.includes("tooshorttoken"), false);
      return true;
    });
  }
});

test("SMS webhook sends neutral JSON with a bearer token and no redirects", async () => {
  const http = mock(202);
  const result = await createSmsSender(settings, "production", http.transport).send(message);
  assert.deepEqual(result, { status: "accepted", reference: message.reference });
  assert.equal(http.calls.length, 1);
  const { url, options } = http.calls[0]!;
  assert.equal(url, webhook.url);
  assert.equal(options?.method, "POST");
  assert.equal(options?.redirect, "error");
  assert.ok(options?.signal instanceof AbortSignal);
  const headers = new Headers(options?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${webhookToken}`);
  assert.equal(headers.get("content-type"), "application/json");
  const body = String(options?.body);
  assert.equal(body.includes(webhookToken), false);
  assert.deepEqual(JSON.parse(body), { to: message.to, text: message.text, reference: message.reference, sender: "WebhookTest" });
});

test("SMS webhook maps 2xx to accepted, 4xx to rejected and everything else to unknown", async () => {
  for (const [status, expected] of [[200, null], [204, null], [400, "sms_rejected"], [404, "sms_rejected"],
    [429, "sms_rejected"], [500, "sms_outcome_unknown"], [503, "sms_outcome_unknown"]] as const) {
    const http = status === 204
      ? { calls: [] as unknown[], transport: (async () => new Response(null, { status: 204 })) as typeof fetch }
      : mock(status);
    const sending = createSmsSender(settings, "production", http.transport).send(message);
    if (expected === null) assert.deepEqual(await sending, { status: "accepted", reference: message.reference });
    else await assert.rejects(sending, errorCode(expected));
  }
});

test("SMS webhook network errors are uncertain and never retried", async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls += 1; throw new TypeError(`fetch failed ${webhookToken}`); };
  await assert.rejects(createSmsSender(settings, "production", transport).send(message), (error: unknown) => {
    assert.ok(error instanceof SmsSendError);
    assert.equal(error.code, "sms_outcome_unknown");
    assert.equal(error.message.includes(webhookToken), false);
    return true;
  });
  assert.equal(calls, 1);
});

test("SMS webhook with invalid settings fails closed before any request", async () => {
  for (const provider of [{ ...webhook, token: "short" }, { ...webhook, url: "http://x.example.com/" },
    { ...webhook, url: "not a url" }, { ...webhook, name: "nope" }]) {
    const http = mock(200);
    const broken = { ...settings, provider } as unknown as typeof settings;
    await assert.rejects(createSmsSender(broken, "production", http.transport).send(message), errorCode("sms_configuration_invalid"));
    assert.equal(http.calls.length, 0);
  }
});

test("SMS webhook logs the provider name and HTTP status but never the token", async () => {
  const entries: Array<{ level: string; fields: Record<string, unknown> }> = [];
  const logger = Object.fromEntries(["info", "debug", "warn", "error"].map((level) =>
    [level, (fields: Record<string, unknown>) => { entries.push({ level, fields }); }])) as never;
  await createSmsSender(settings, "production", mock(200).transport, logger).send(message);
  const accepted = entries.find((entry) => entry.fields.event === "guest_sms_send_accepted");
  assert.ok(accepted);
  assert.equal(accepted.fields.provider, "webhook");
  assert.equal(accepted.fields.httpStatus, 200);
  assert.equal(JSON.stringify(entries).includes(webhookToken), false);
});
