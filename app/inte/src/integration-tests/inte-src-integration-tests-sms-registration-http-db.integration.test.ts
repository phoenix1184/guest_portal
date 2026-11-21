test("RACE-03 parallel phone changes cannot bypass the device send budget", { timeout: 20000 }, async () => {
  const limited: EnabledSmsConfig = { ...sms, sendMaxPerDeviceHour: 1 };
  const log = captureLogger();
  const instance = await app(deps({ sms: limited,
    sender: createSmsSender(limited, ADAPTER_ENV_FOR_MOCK_GATEWAY, gateway.transport, log.logger)
  }, log));
  const m = mac();
  const numbers = Array.from({ length: 6 }, () => phone());
  const globalKey = smsBudgetKey(sms.otpHmacSecret, "send-global-hour", []);
  const usedBefore = Number((await pool.query("SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1", [globalKey])).rows[0]?.used ?? 0);
  const results = await Promise.all(numbers.map((p) => register(instance, { phone: p, clientMac: m })));
  assert.equal(results.filter((result) => result.statusCode === 202).length, 1);
  assert.equal(results.filter((result) => result.statusCode === 429).length, 5);
  for (const result of results.filter((result) => result.statusCode === 429)) {
    assert.equal(result.body.reason, "rate_limited");
    assert.ok(Number(result.headers["retry-after"]) > 0);
  }
  assert.equal(gateway.requests.length, 1);
  const registrations = await pool.query("SELECT id FROM public.registrations WHERE phone=ANY($1::text[])", [numbers]);
  assert.equal(registrations.rowCount, 1);
  const pending = await pool.query("SELECT c.id FROM public.sms_otp_challenges c JOIN public.registration_devices d ON d.id=c.device_id WHERE c.phone=ANY($1::text[]) AND d.client_mac=$2 AND c.status='pending'", [numbers, m]);
  assert.equal(pending.rowCount, 1);
  const deviceKey = smsBudgetKey(sms.otpHmacSecret, "send-device-hour", [m]);
  assert.equal((await pool.query("SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1", [deviceKey])).rows[0].used, 1);
  assert.equal(Number((await pool.query("SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1", [globalKey])).rows[0].used), usedBefore + 1);
});

describe("SMS controlled request races", () => {
  test("RACE-01 resend invalidates the old code before the replacement dispatch completes", { timeout: 20000 }, async (t) => {
    const activator = createActivator();
    const d = deps({ activate: activator.fn });
    const underlying = d.sender;
    let sends = 0;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sender: SmsSender = { async send(message) {
      sends += 1;
      if (sends === 2) { entered(); await gate; }
      return underlying.send(message);
    } };
    const instance = await app({ ...d, sender });
    const p = phone(); const m = mac();
    const first = await register(instance, { phone: p, clientMac: m });
    assert.equal(first.statusCode, 202, first.raw);
    const oldCode = gateway.lastCode();
    await elapseCooldown(p);
    const pending = register(instance, { phone: p, clientMac: m });
    const aborted = new Promise<never>((_resolve, reject) => {
      t.signal.addEventListener("abort", () => reject(new Error("Race test aborted")), { once: true });
    });
    try {
      await Promise.race([waiting, aborted, pending.then((response) => {
        throw new Error(`Resend finished before dispatch barrier: ${response.statusCode}`);
      })]);
      assert.equal((await challenge(first.body.challengeId)).status, "cancelled");
      const stale = await verify(instance, { challengeId: first.body.challengeId, clientMac: m, code: oldCode });
      assert.equal(stale.statusCode, 400, stale.raw);
      assert.equal(stale.body.reason, "challenge_cancelled");
      assert.equal(activator.calls.length, 0);
      assert.equal(gateway.requests.length, 1);
      const rows = (await pool.query("SELECT id FROM public.sms_otp_challenges WHERE device_id=$1 AND status='pending'", [(await challenge(first.body.challengeId)).device_id])).rows;
      assert.equal(rows.length, 1);
      const early = await verify(instance, { challengeId: rows[0].id, clientMac: m, code: oldCode });
      assert.equal(early.statusCode, 400, early.raw);
      assert.equal(early.body.reason, "challenge_not_found");
    } finally {
      release();
      await pending;
    }
    const second = await pending;
    assert.equal(second.statusCode, 202, second.raw);
    const ok = await verify(instance, { challengeId: second.body.challengeId, clientMac: m, code: gateway.lastCode() });
    assert.equal(ok.statusCode, 200, ok.raw);
    assert.equal(activator.calls.length, 1);
    assert.equal(sends, 2);
    assert.equal(gateway.requests.length, 2);
  });

  test("RACE-02 parallel requests for the same phone and device create one pending challenge and one SMS", { timeout: 20000 }, async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    const results = await Promise.all(Array.from({ length: 6 }, () => register(instance, { phone: p, clientMac: m })));
    assert.equal(results.filter((result) => result.statusCode === 202).length, 1);
    assert.equal(results.filter((result) => result.statusCode === 429).length, 5);
    const winner = results.find((result) => result.statusCode === 202)!;
    const winnerRow = await challenge(winner.body.challengeId);
    assert.ok(winnerRow);
    assert.equal((await pool.query("SELECT client_mac FROM public.registration_devices WHERE id=$1", [winnerRow.device_id])).rows[0].client_mac, m);
    const count = (await pool.query("SELECT count(*)::integer AS n FROM public.sms_otp_challenges c JOIN public.registration_devices d ON d.id=c.device_id WHERE c.phone=$1 AND d.client_mac=$2 AND c.status='pending'", [p, m])).rows[0].n;
    assert.equal(count, 1);
    assert.equal(gateway.requests.length, 1);
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { pool } from "../../../prod/src/db/prod-src-db-index.js";
import { config } from "../../../prod/src/prod-src-config.js";
import type { AppEnv } from "../../../prod/src/lib/prod-src-lib-app-mode.js";
import { createSmsSender, type SmsSender } from "../../../prod/src/lib/prod-src-lib-sms.js";
import { smsOtpAlphabet } from "../../../prod/src/lib/prod-src-lib-sms-otp-crypto.js";
import {
  expireStaleSmsChallenges,
  normalizeSmsPhone,
  smsBudgetKey,
  smsSendBudgets,
  type EnabledSmsConfig,
  type SmsRegistrationDeps
} from "../../../prod/src/lib/prod-src-lib-sms-registration.js";
import { smsRegistrationRoutes } from "../../../prod/src/routes/prod-src-routes-sms-registration.js";
import {
  captureLogger,
  SEVEN_GATEWAY_URL,
  randomTestMac,
  randomTestPhone,
  startMockSmsGateway,
  type MockSmsGateway, challengeIdFromReference, sevenKey } from "./inte-src-integration-tests-sms-test-support.js";

// End-to-end SMS registration against guest_portal_test:
// HTTP route -> registration/device/challenge rows -> real seven adapter -> local mock gateway
// -> code taken from the delivered SMS text -> verification -> mocked WLAN activation.
// No real SMS, MikroTik or other external connection is used.

// The adapter itself refuses APP_ENV=test (covered separately below). For the mock-gateway path it
// receives a non-test environment while its transport is pinned to the loopback mock.
const ADAPTER_ENV_FOR_MOCK_GATEWAY: AppEnv = "production";

let sms: EnabledSmsConfig;
let gateway: MockSmsGateway;
const trackedPhones = new Set<string>();
const trackedMacs = new Set<string>();
const apps: FastifyInstance[] = [];

function phone(): string { const value = randomTestPhone(); trackedPhones.add(value); return value; }
function mac(): string { const value = randomTestMac(); trackedMacs.add(value); return value; }

type Activation = { registrationId: number; deviceId: number };
function createActivator(mode: "ok" | "fail" = "ok") {
  const calls: Activation[] = [];
  const fn = async (registrationId: number, deviceId: number) => {
    calls.push({ registrationId, deviceId });
    if (mode === "fail") throw new Error("mock activation failure");
    // Mirror the state change of the real activation without MikroTik.
    await pool.query(`UPDATE public.registration_devices SET status = 'active', activated_at = clock_timestamp(),
      updated_at = clock_timestamp() WHERE id = $1`, [deviceId]);
    await pool.query(`UPDATE public.registrations SET expires_at = COALESCE(expires_at,
      clock_timestamp() + access_duration_hours * interval '1 hour') WHERE id = $1`, [registrationId]);
    return { status: "ok", mock: true, registrationId, deviceId };
  };
  return { calls, fn };
}

function deps(overrides: Partial<SmsRegistrationDeps> = {}, log = captureLogger()): SmsRegistrationDeps {
  return {
    pool,
    sms,
    sender: createSmsSender(sms, ADAPTER_ENV_FOR_MOCK_GATEWAY, gateway.transport, log.logger),
    // Test-only authorization double; router identity checks are tested separately.
    authorizeDevice: async () => undefined,
    activate: createActivator().fn,
    guestWifiSsid: config.guestWifiSsid,
    publicBaseUrl: config.publicBaseUrl,
    maxDevicesPerAccess: config.access.maxDevicesPerAccess,
    locale: config.locale,
    logger: log.logger,
    ...overrides
  };
}

async function app(d: SmsRegistrationDeps): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(smsRegistrationRoutes(d));
  apps.push(instance);
  return instance;
}

async function register(instance: FastifyInstance, body: Record<string, unknown>) {
  const response = await instance.inject({ method: "POST", url: "/sms/register", remoteAddress: "192.0.2.10", payload: body });
  const publicBody = response.json();
  if (response.statusCode === 202) {
    assert.deepEqual(Object.keys(publicBody).sort(), ["challengeId", "codeLength", "delivery", "expiresAt", "status"]);
  }
  return { statusCode: response.statusCode, headers: response.headers, body: publicBody, raw: response.body };
}

async function verify(instance: FastifyInstance, body: Record<string, unknown>) {
  const response = await instance.inject({ method: "POST", url: "/sms/verify", remoteAddress: "192.0.2.10", payload: body });
  return { statusCode: response.statusCode, headers: response.headers, body: response.json(), raw: response.body };
}

async function challenge(id: string) {
  return (await pool.query(`SELECT * FROM public.sms_otp_challenges WHERE id = $1`, [id])).rows[0];
}

async function elapseCooldown(phoneNumber: string): Promise<void> {
  await pool.query(`UPDATE public.sms_otp_security_budgets SET expires_at = clock_timestamp() - interval '1 second'
    WHERE budget_key = $1`, [smsBudgetKey(sms.otpHmacSecret, "send-phone-cooldown", [phoneNumber])]);
}

async function expireChallenge(id: string): Promise<void> {
  await pool.query(`UPDATE public.sms_otp_challenges SET created_at = clock_timestamp() - interval '1 hour',
    expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
}

function wrongCode(code: string): string {
  const replacement = smsOtpAlphabet.split("").find((character) => character !== code[0])!;
  return replacement + code.slice(1);
}

before(async () => {
  assert.equal(process.env.APP_ENV, "test");
  const identity = (await pool.query("SELECT current_database() AS db, current_user AS role")).rows[0];
  assert.equal(identity.db, "guest_portal_test");
  assert.equal(identity.role, "guest_portal_test_runner");
  assert.ok(config.sms.enabled, "SMS test values must be configured in inte/guest-portal.test.env");
  sms = config.sms as EnabledSmsConfig;
  gateway = await startMockSmsGateway();
});

afterEach(async () => {
  gateway.reset();
  while (apps.length) await apps.pop()!.close();
  if (trackedPhones.size) {
    await pool.query("DELETE FROM public.registrations WHERE phone = ANY($1::text[])", [[...trackedPhones]]);
  }
  const keys = [...trackedPhones].flatMap((p) => smsSendBudgets(sms, p, "00:00:00:00:00:00").slice(0, 2).map((b) => b.key))
    .concat([...trackedMacs].map((m) => smsBudgetKey(sms.otpHmacSecret, "send-device-hour", [m])));
  if (keys.length) await pool.query("DELETE FROM public.sms_otp_security_budgets WHERE budget_key = ANY($1::text[])", [keys]);
  // Test isolation only: independent cases must not consume each other's daily quota.
  await pool.query("DELETE FROM public.sms_otp_security_budgets WHERE budget_key = $1",
    [smsBudgetKey(sms.otpHmacSecret, "send-global-day", [])]);
  trackedPhones.clear();
  trackedMacs.clear();
});

after(async () => {
  try {
    await pool.query("DELETE FROM public.sms_otp_security_budgets WHERE budget_key = ANY($1::text[])",
      [["send-global-hour", "send-global-day"].map(scope => smsBudgetKey(sms.otpHmacSecret, scope, []))]);
    await gateway?.close();
  } finally {
    await pool.end();
  }
});

describe("SMS E2E: registration and verification", () => {
  test("E2E-01 initial registration delivers SMS via gateway and activates the requesting device", async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const p = phone(); const m = mac();
    const issued = await register(instance, { phone: p, fullName: "SMS Testgast", clientMac: m });
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal(issued.body.delivery, "accepted");
    assert.equal((await challenge(issued.body.challengeId)).purpose, "initial_registration");
    assert.equal(issued.body.codeLength, sms.otpLength);

    assert.equal(gateway.requests.length, 1);
    const sent = gateway.requests[0]!;
    assert.equal(sent.headers["x-api-key"], sevenKey(sms));
    const msg = sent.body;
    assert.equal(msg.from, sms.sender);
    assert.equal(msg.to, p);
    assert.equal(challengeIdFromReference(msg.foreign_id), issued.body.challengeId);
    assert.ok(msg.text.includes(config.guestWifiSsid));
    const code = gateway.lastCode();
    assert.equal(code.length, sms.otpLength);
    assert.ok(msg.text.endsWith(`@${new URL(config.publicBaseUrl).hostname} #${code}`));
    assert.equal(issued.raw.includes(code), false, "HTTP response must not contain the code");

    const row = await challenge(issued.body.challengeId);
    assert.equal(row.status, "pending");
    assert.equal(row.dispatch_status, "accepted");
    assert.ok(row.accepted_at);
    assert.equal(JSON.stringify(row).includes(code), false, "no plaintext OTP in the database");
    const registration = (await pool.query("SELECT * FROM public.registrations WHERE id = $1", [row.registration_id])).rows[0];
    assert.equal(registration.registration_method, "sms");
    assert.equal(registration.phone, p);
    assert.equal(registration.full_name, "SMS Testgast");
    assert.equal(registration.status, "pending");
    assert.equal(registration.email, null);

    const verified = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code });
    assert.equal(verified.statusCode, 200, verified.raw);
    assert.equal(verified.body.registrationId, row.registration_id);
    assert.equal(verified.body.deviceId, row.device_id);
    assert.deepEqual(activator.calls, [{ registrationId: row.registration_id, deviceId: row.device_id }]);
    const consumed = await challenge(issued.body.challengeId);
    assert.equal(consumed.status, "consumed");
    assert.ok(consumed.consumed_at);
    assert.equal((await pool.query("SELECT status FROM public.registrations WHERE id = $1", [row.registration_id])).rows[0].status, "verified");
    assert.equal((await pool.query("SELECT status FROM public.registration_devices WHERE id = $1", [row.device_id])).rows[0].status, "active");
  });

  test("E2E-02 phone formats are normalized to E.164 (spaces, 00 prefix)", async () => {
    const instance = await app(deps());
    const p = phone();
    const formatted = `00${p.slice(1, 3)} ${p.slice(3, 5)} ${p.slice(5, 8)} ${p.slice(8)}`;
    const issued = await register(instance, { phone: formatted, clientMac: mac() });
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal((await challenge(issued.body.challengeId)).phone, p);
    for (const [input, expected] of [["+41 79 123 45 67", "+41791234567"], ["0041-79-123-45-67", "+41791234567"],
      ["079 123 45 67", null], ["+41abc", null], ["+4179", null], ["", null]] as const) {
      assert.equal(normalizeSmsPhone(input), expected, input);
    }
  });

  test("E2E-03 returning guest can enter an existing code by phone number (no challenge ID)", async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    const issued = await register(instance, { phone: p, clientMac: m });
    const code = gateway.lastCode();
    const verified = await verify(instance, { phone: `${p.slice(0, 3)} ${p.slice(3)}`, clientMac: m.toLowerCase(), code: ` ${code.toLowerCase()} ` });
    assert.equal(verified.statusCode, 200, verified.raw);
    assert.equal(verified.body.deviceId, (await challenge(issued.body.challengeId)).device_id);
  });

  test("E2E-04 additional device (laptop) is bound to the device that entered the code", async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const p = phone(); const phoneDevice = mac(); const laptop = mac();
    const first = await register(instance, { phone: p, clientMac: phoneDevice });
    assert.equal((await verify(instance, { challengeId: first.body.challengeId, clientMac: phoneDevice, code: gateway.lastCode() })).statusCode, 200);

    await elapseCooldown(p);
    const second = await register(instance, { phone: p, clientMac: laptop });
    assert.equal(second.statusCode, 202, second.raw);
    const firstRow = await challenge(first.body.challengeId);
    const secondRow = await challenge(second.body.challengeId);
    assert.equal(secondRow.purpose, "additional_device");
    assert.equal(secondRow.registration_id, firstRow.registration_id);
    assert.notEqual(secondRow.device_id, firstRow.device_id);
    assert.equal((await pool.query("SELECT request_type FROM public.registration_devices WHERE id = $1", [secondRow.device_id])).rows[0].request_type, "additional");
    const code = gateway.lastCode();

    const wrongDevice = await verify(instance, { challengeId: second.body.challengeId, clientMac: phoneDevice, code });
    assert.equal(wrongDevice.statusCode, 400);
    assert.equal(wrongDevice.body.reason, "challenge_not_found");
    const ok = await verify(instance, { challengeId: second.body.challengeId, clientMac: laptop, code });
    assert.equal(ok.statusCode, 200, ok.raw);
    assert.equal(ok.body.purpose, "additional_device");
    assert.deepEqual(activator.calls.at(-1), { registrationId: firstRow.registration_id, deviceId: secondRow.device_id });
  });

  test("E2E-05 holiday guest request starts with 24 hours and waits for approval", async () => {
    const instance = await app(deps());
    const issued = await register(instance, { phone: phone(), clientMac: mac(), isHolidayGuest: true });
    assert.equal(issued.statusCode, 202, issued.raw);
    const row = (await pool.query("SELECT is_holiday_guest, access_duration_hours, holiday_requested_at, holiday_decision FROM public.registrations WHERE id = $1", [(await challenge(issued.body.challengeId)).registration_id])).rows[0];
    // Self-service never grants 30 days directly: 24 hours plus a stored request for the administrator.
    assert.equal(row.is_holiday_guest, false);
    assert.equal(row.access_duration_hours, 24);
    assert.ok(row.holiday_requested_at instanceof Date);
    assert.equal(row.holiday_decision, null);
  });

  test("E2E-06 logs and responses never contain phone number or code outside debug level", async () => {
    const log = captureLogger();
    const instance = await app(deps({}, log));
    const p = phone();
    const m = mac();
    const issued = await register(instance, { phone: p, clientMac: m });
    const code = gateway.lastCode();
    await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: wrongCode(code) });
    await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code });
    const visible = JSON.stringify(log.entries.filter((entry) => entry.level !== "debug"));
    assert.ok(log.entries.length > 0);
    assert.equal(visible.includes(p), false);
    assert.equal(visible.includes(p.slice(1)), false);
    assert.equal(visible.includes(code), false);
    assert.equal(visible.includes(sevenKey(sms)), false);
    assert.equal(visible.includes(sms.otpHmacSecret), false);
  });
});

describe("SMS mock gateway integration", () => {
  test("GW-01 gateway HTTP 4xx rejection cancels the challenge (502 sms_rejected)", async () => {
    const instance = await app(deps());
    const m = mac();
    gateway.setBehavior({ kind: "http_status", status: 400 });
    const issued = await register(instance, { phone: phone(), clientMac: m });
    assert.equal(issued.statusCode, 502, issued.raw);
    assert.equal(issued.body.reason, "sms_rejected");
    const row = (await pool.query("SELECT status, dispatch_status FROM public.sms_otp_challenges WHERE phone = $1", [gateway.requests[0]!.body.to])).rows[0];
    assert.equal(row.status, "cancelled");
    assert.equal(row.dispatch_status, "rejected");
    const attempt = await verify(instance, { challengeId: challengeIdFromReference(gateway.requests[0]!.body.foreign_id), clientMac: m, code: gateway.lastCode() });
    assert.equal(attempt.statusCode, 400);
    assert.equal(attempt.body.reason, "challenge_not_found");
  });

  test("GW-02 provider errorCode and per-message rejection are treated as rejected", async () => {
    for (const behavior of [{ kind: "provider_error", errorCode: 305 }, { kind: "message_rejected" }] as const) {
      const instance = await app(deps());
      gateway.setBehavior(behavior);
      const issued = await register(instance, { phone: phone(), clientMac: mac() });
      assert.equal(issued.statusCode, 502, `${behavior.kind}: ${issued.raw}`);
      assert.equal(issued.body.reason, "sms_rejected");
      const reference = challengeIdFromReference(gateway.requests.at(-1)!.body.foreign_id);
      assert.equal((await challenge(reference)).dispatch_status, "rejected");
    }
  });

  test("GW-03 gateway 5xx gives an uncertain outcome; the delivered code stays verifiable", async () => {
    const instance = await app(deps());
    const m = mac();
    gateway.setBehavior({ kind: "http_status", status: 503 });
    const issued = await register(instance, { phone: phone(), clientMac: m });
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal(issued.body.delivery, "uncertain");
    const row = await challenge(issued.body.challengeId);
    assert.equal(row.status, "pending");
    assert.equal(row.dispatch_status, "outcome_unknown");
    assert.equal(row.accepted_at, null);
    const ok = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() });
    assert.equal(ok.statusCode, 200, ok.raw);
    assert.equal((await challenge(issued.body.challengeId)).status, "consumed");
  });

  test("GW-04 gateway timeout aborts after SMS_REQUEST_TIMEOUT_MS without retry", { timeout: 30000 }, async () => {
    const instance = await app(deps());
    gateway.setBehavior({ kind: "delay", ms: sms.requestTimeoutMs + 3000 });
    const started = Date.now();
    const issued = await register(instance, { phone: phone(), clientMac: mac() });
    const elapsed = Date.now() - started;
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal(issued.body.delivery, "uncertain");
    assert.ok(elapsed >= sms.requestTimeoutMs - 50, `aborted too early: ${elapsed} ms`);
    assert.ok(elapsed < sms.requestTimeoutMs + 1500, `timeout not enforced: ${elapsed} ms`);
    assert.equal(gateway.requests.length, 1, "no automatic retry");
    assert.equal((await challenge(issued.body.challengeId)).dispatch_status, "outcome_unknown");
  });

  test("GW-05 malformed gateway response is an uncertain outcome", async () => {
    const instance = await app(deps());
    gateway.setBehavior({ kind: "malformed" });
    const issued = await register(instance, { phone: phone(), clientMac: mac() });
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal(issued.body.delivery, "uncertain");
  });

  test("GW-06 adapter test-mode guard blocks dispatch; challenge cancelled (503)", async () => {
    let calls = 0;
    const counting: typeof fetch = async (input, init) => { calls += 1; return gateway.transport(input, init); };
    const instance = await app(deps({ sender: createSmsSender(sms, "test", counting) }));
    const issued = await register(instance, { phone: phone(), clientMac: mac() });
    assert.equal(issued.statusCode, 503, issued.raw);
    assert.equal(issued.body.reason, "sms_unavailable");
    assert.equal(calls, 0);
    assert.equal(gateway.requests.length, 0);
  });

  test("GW-07 unexpected sender exception is treated as an uncertain outcome", async () => {
    const broken: SmsSender = { async send() { throw new Error("socket hang up"); } };
    const instance = await app(deps({ sender: broken }));
    const issued = await register(instance, { phone: phone(), clientMac: mac() });
    assert.equal(issued.statusCode, 202, issued.raw);
    assert.equal(issued.body.delivery, "uncertain");
  });

  test("GW-08 the transport never leaves the seven endpoint", () => {
    assert.equal(SEVEN_GATEWAY_URL, "https://gateway.seven.io/api/sms");
    return assert.rejects(gateway.transport("https://example.invalid/", {}));
  });
});

describe("SMS verification code timeout handling", () => {
  test("TO-01 expiry is set to creation time + SMS_OTP_TTL_MINUTES", async () => {
    const instance = await app(deps());
    const issued = await register(instance, { phone: phone(), clientMac: mac() });
    const row = await challenge(issued.body.challengeId);
    const ttl = new Date(row.expires_at).getTime() - new Date(row.created_at).getTime();
    assert.ok(Math.abs(ttl - sms.otpTtlMinutes * 60_000) < 1000, `ttl ${ttl} ms`);
    assert.equal(new Date(issued.body.expiresAt).getTime(), new Date(row.expires_at).getTime());
  });

  test("TO-02 expired code is rejected with 410, marked expired and never activates", async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const code = gateway.lastCode();
    await expireChallenge(issued.body.challengeId);
    for (let i = 0; i < 2; i++) {
      const response = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code });
      assert.equal(response.statusCode, 410, response.raw);
      assert.equal(response.body.reason, "code_expired");
    }
    const row = await challenge(issued.body.challengeId);
    assert.equal(row.status, "expired");
    assert.equal(row.attempt_count, 0);
    assert.equal(activator.calls.length, 0);
    assert.equal((await pool.query("SELECT status FROM public.registration_devices WHERE id = $1", [row.device_id])).rows[0].status, "pending");
  });

  test("TO-03 code entered shortly before expiry is still accepted", async () => {
    const instance = await app(deps());
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    await pool.query("UPDATE public.sms_otp_challenges SET created_at = clock_timestamp() - interval '9 minutes', expires_at = clock_timestamp() + interval '3 seconds' WHERE id = $1", [issued.body.challengeId]);
    const response = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() });
    assert.equal(response.statusCode, 200, response.raw);
  });

  test("TO-04 expiry sweep marks only overdue pending challenges as expired", async () => {
    const instance = await app(deps());
    const overdue = await register(instance, { phone: phone(), clientMac: mac() });
    const fresh = await register(instance, { phone: phone(), clientMac: mac() });
    await expireChallenge(overdue.body.challengeId);
    assert.ok(await expireStaleSmsChallenges(pool) >= 1);
    assert.equal((await challenge(overdue.body.challengeId)).status, "expired");
    assert.equal((await challenge(fresh.body.challengeId)).status, "pending");
  });

  test("TO-05 resend within cooldown is refused with Retry-After; first code remains valid", async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    const first = await register(instance, { phone: p, clientMac: m });
    const second = await register(instance, { phone: p, clientMac: m });
    assert.equal(second.statusCode, 429, second.raw);
    assert.equal(second.body.reason, "rate_limited");
    const retryAfter = Number(second.headers["retry-after"]);
    assert.ok(retryAfter >= 1 && retryAfter <= sms.resendCooldownSeconds, `Retry-After ${retryAfter}`);
    assert.equal(gateway.requests.length, 1);
    assert.equal((await challenge(first.body.challengeId)).status, "pending");
  });

  test("TO-06 resend after cooldown replaces the old challenge; old code is rejected", async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    const first = await register(instance, { phone: p, clientMac: m });
    const oldCode = gateway.lastCode();
    await elapseCooldown(p);
    const second = await register(instance, { phone: p, clientMac: m });
    assert.equal(second.statusCode, 202, second.raw);
    assert.equal((await challenge(second.body.challengeId)).device_id, (await challenge(first.body.challengeId)).device_id);
    assert.equal((await challenge(first.body.challengeId)).status, "cancelled");
    const pending = await pool.query("SELECT count(*)::int AS n FROM public.sms_otp_challenges WHERE device_id = $1 AND status = 'pending'", [(await challenge(first.body.challengeId)).device_id]);
    assert.equal(pending.rows[0].n, 1);
    const old = await verify(instance, { challengeId: first.body.challengeId, clientMac: m, code: oldCode });
    assert.equal(old.statusCode, 400);
    assert.equal(old.body.reason, "challenge_cancelled");
    assert.equal((await verify(instance, { challengeId: second.body.challengeId, clientMac: m, code: gateway.lastCode() })).statusCode, 200);
  });

  test("TO-07 new code after expiry works, expired code does not", async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    const first = await register(instance, { phone: p, clientMac: m });
    const oldCode = gateway.lastCode();
    await expireChallenge(first.body.challengeId);
    await elapseCooldown(p);
    const second = await register(instance, { phone: p, clientMac: m });
    assert.equal(second.statusCode, 202, second.raw);
    const newCode = gateway.lastCode();
    const stale = await verify(instance, { challengeId: first.body.challengeId, clientMac: m, code: oldCode });
    assert.equal(stale.statusCode, 410, stale.raw);
    assert.equal(stale.body.reason, "code_expired");
    const invalid = await verify(instance, { challengeId: second.body.challengeId, clientMac: m, code: wrongCode(newCode) });
    assert.equal(invalid.statusCode, 400, invalid.raw);
    assert.equal(invalid.body.reason, "code_invalid");
    assert.equal((await verify(instance, { challengeId: second.body.challengeId, clientMac: m, code: newCode })).statusCode, 200);
    assert.equal((await challenge(first.body.challengeId)).status, "expired");
  });
});

describe("SMS failure cases", () => {
  test("FC-01 invalid registration input is rejected without DB rows, budgets or SMS", async () => {
    const instance = await app(deps());
    const before = (await pool.query("SELECT (SELECT count(*) FROM public.registrations)::int AS r, (SELECT count(*) FROM public.sms_otp_security_budgets)::int AS b")).rows[0];
    for (const body of [{}, { clientMac: mac() }, { phone: "079 123 45 67", clientMac: mac() },
      { phone: "+41abc", clientMac: mac() }, { phone: 41791234567, clientMac: mac() },
      { phone: phone() }, { phone: phone(), clientMac: "not-a-mac" }]) {
      const response = await register(instance, body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(response.body.reason, "input_invalid");
    }
    const afterCounts = (await pool.query("SELECT (SELECT count(*) FROM public.registrations)::int AS r, (SELECT count(*) FROM public.sms_otp_security_budgets)::int AS b")).rows[0];
    assert.deepEqual(afterCounts, before);
    assert.equal(gateway.requests.length, 0);
  });

  test("FC-02 invalid verification input and unknown challenges are rejected", async () => {
    const instance = await app(deps());
    const m = mac();
    for (const body of [{}, { challengeId: randomUUID(), code: "ABC234" }, { challengeId: "not-a-uuid", clientMac: m, code: "ABC234" },
      { clientMac: m, code: "ABC234" }, { challengeId: randomUUID(), clientMac: m, code: "AB" },
      { challengeId: randomUUID(), clientMac: m, code: "ABCDEFGH" }]) {
      const response = await verify(instance, body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(response.body.reason, "input_invalid");
    }
    const unknown = await verify(instance, { challengeId: randomUUID(), clientMac: m, code: "482734" });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.body.reason, "challenge_not_found");
  });

  test("FC-03 wrong codes count attempts and lock the challenge at SMS_OTP_MAX_ATTEMPTS", async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const code = gateway.lastCode();
    for (let attempt = 1; attempt < sms.otpMaxAttempts; attempt++) {
      const response = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: wrongCode(code) });
      assert.equal(response.statusCode, 400, response.raw);
      assert.equal(response.body.reason, "code_invalid");
      assert.equal(response.body.attemptsRemaining, sms.otpMaxAttempts - attempt);
    }
    const last = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: "000000".slice(0, sms.otpLength) });
    assert.equal(last.statusCode, 429, last.raw);
    assert.equal(last.body.reason, "code_locked");
    const correct = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code });
    assert.equal(correct.statusCode, 429);
    assert.equal(correct.body.reason, "code_locked");
    const row = await challenge(issued.body.challengeId);
    assert.equal(row.status, "locked");
    assert.equal(row.attempt_count, sms.otpMaxAttempts);
    assert.equal(activator.calls.length, 0);
  });

  test("FC-04 a used code cannot be replayed", async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const code = gateway.lastCode();
    assert.equal((await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code })).statusCode, 200);
    const replay = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code });
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.body.reason, "code_already_used");
    assert.equal(activator.calls.length, 1);
  });

  test("FC-05 concurrent correct submissions activate exactly once", { timeout: 20000 }, async () => {
    const activator = createActivator();
    const instance = await app(deps({ activate: activator.fn }));
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const code = gateway.lastCode();
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code })));
    assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
    assert.ok(results.filter((r) => r.statusCode !== 200).every((r) => r.body.reason === "code_already_used"));
    assert.equal(activator.calls.length, 1);
  });

  test("FC-06 transplanting a code HMAC to another challenge never verifies, even for identical random codes", async () => {
    const instance = await app(deps());
    const mA = mac(); const mB = mac();
    const a = await register(instance, { phone: phone(), clientMac: mA });
    const codeA = gateway.lastCode();
    const b = await register(instance, { phone: phone(), clientMac: mB });
    const source = await challenge(a.body.challengeId);
    await pool.query(
      "UPDATE public.sms_otp_challenges SET code_hash=$2 WHERE id=$1",
      [b.body.challengeId, source.code_hash]);
    const response = await verify(instance, { challengeId: b.body.challengeId, clientMac: mB, code: codeA });
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.reason, "code_invalid");
  });

  test("FC-07 hourly send limit per phone number (SMS_SEND_MAX_PER_PHONE_HOUR)", { timeout: 20000 }, async () => {
    const instance = await app(deps());
    const p = phone(); const m = mac();
    for (let i = 0; i < sms.sendMaxPerPhoneHour; i++) {
      await elapseCooldown(p);
      const ok = await register(instance, { phone: p, clientMac: m });
      assert.equal(ok.statusCode, 202, ok.raw);
    }
    await elapseCooldown(p);
    const limited = await register(instance, { phone: p, clientMac: m });
    assert.equal(limited.statusCode, 429, limited.raw);
    assert.equal(limited.body.reason, "rate_limited");
    assert.ok(Number(limited.headers["retry-after"]) > 0);
    assert.equal(gateway.requests.length, sms.sendMaxPerPhoneHour);
  });

  test("FC-08 hourly send limit per device (SMS_SEND_MAX_PER_DEVICE_HOUR) across phone numbers", { timeout: 20000 }, async () => {
    const instance = await app(deps());
    const m = mac();
    for (let i = 0; i < sms.sendMaxPerDeviceHour; i++) {
      assert.equal((await register(instance, { phone: phone(), clientMac: m })).statusCode, 202);
    }
    const limited = await register(instance, { phone: phone(), clientMac: m });
    assert.equal(limited.statusCode, 429, limited.raw);
    assert.equal(gateway.requests.length, sms.sendMaxPerDeviceHour);
  });

  test("FC-09 already active device is refused before any SMS is sent", async () => {
    const instance = await app(deps());
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    assert.equal((await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() })).statusCode, 200);
    const again = await register(instance, { phone: phone(), clientMac: m });
    assert.equal(again.statusCode, 409, again.raw);
    assert.deepEqual(again.body, { status: "error",
      message: "Die Codeanforderung konnte nicht abgeschlossen werden. Bitte prüfe die Angaben oder verwende einen bereits erhaltenen SMS-Code." });
    assert.equal(gateway.requests.length, 1);
  });

  test("FC-10 device limit per access is enforced for additional devices", async () => {
    const instance = await app(deps({ maxDevicesPerAccess: 1 }));
    const p = phone(); const m = mac();
    const issued = await register(instance, { phone: p, clientMac: m });
    assert.equal((await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() })).statusCode, 200);
    await elapseCooldown(p);
    const extra = await register(instance, { phone: p, clientMac: mac() });
    assert.equal(extra.statusCode, 409, extra.raw);
    assert.deepEqual(extra.body, { status: "error",
      message: "Die Codeanforderung konnte nicht abgeschlossen werden. Bitte prüfe die Angaben oder verwende einen bereits erhaltenen SMS-Code." });
    assert.equal(gateway.requests.length, 1);
  });

  test("FC-11 activation failure after a valid code returns 502 with IDs; verification persists", async () => {
    const activator = createActivator("fail");
    const instance = await app(deps({ activate: activator.fn }));
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const response = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() });
    assert.equal(response.statusCode, 502, response.raw);
    assert.equal(response.body.reason, "activation_failed");
    const persisted = await challenge(issued.body.challengeId);
    assert.equal(response.body.registrationId, persisted.registration_id);
    assert.equal(response.body.deviceId, persisted.device_id);
    assert.ok(response.body.message.includes(config.guestWifiSsid));
    assert.equal((await challenge(issued.body.challengeId)).status, "consumed");
    assert.equal((await pool.query("SELECT status FROM public.registration_devices WHERE id = $1", [persisted.device_id])).rows[0].status, "verified");
  });

  test("FC-12 inactive registration cannot be verified", async () => {
    const instance = await app(deps());
    const m = mac();
    const issued = await register(instance, { phone: phone(), clientMac: m });
    const persisted = await challenge(issued.body.challengeId);
    assert.equal((await pool.query("UPDATE public.registrations SET status = 'cancelled' WHERE id = $1", [persisted.registration_id])).rowCount, 1);
    const response = await verify(instance, { challengeId: issued.body.challengeId, clientMac: m, code: gateway.lastCode() });
    assert.equal(response.statusCode, 409, response.raw);
    assert.equal(response.body.reason, "registration_inactive");
  });

  test("FC-13 send budget is not bypassed by parallel requests", { timeout: 20000 }, async () => {
    const instance = await app(deps());
    const p = phone();
    const results = await Promise.all(Array.from({ length: 6 }, () => register(instance, { phone: p, clientMac: mac() })));
    assert.equal(results.filter((r) => r.statusCode === 202).length, 1);
    assert.ok(results.filter((r) => r.statusCode !== 202).every((r) => r.statusCode === 429));
    assert.equal(gateway.requests.length, 1);
  });
});

test("F6 a pending SMS registration of another device is not reused: name and holiday request stay with their own device", { timeout: 20000 }, async () => {
  const instance = await app(deps());
  const p = phone(); const attackerMac = mac(); const ownerMac = mac();
  const first = await register(instance, { phone: p, clientMac: attackerMac, fullName: "Fake Name", isHolidayGuest: true });
  assert.equal(first.statusCode, 202, first.raw);
  await elapseCooldown(p);
  const second = await register(instance, { phone: p, clientMac: ownerMac, fullName: "Real Owner", isHolidayGuest: false });
  assert.equal(second.statusCode, 202, second.raw);
  const rows = (await pool.query("SELECT full_name, holiday_requested_at IS NOT NULL AS holiday FROM public.registrations WHERE phone=$1 ORDER BY id", [p])).rows;
  assert.deepEqual(rows.map((row) => [row.full_name, row.holiday]), [["Fake Name", true], ["Real Owner", false]]);
  await elapseCooldown(p);
  const again = await register(instance, { phone: p, clientMac: ownerMac, fullName: "Real Owner", isHolidayGuest: false });
  assert.equal(again.statusCode, 202, again.raw);
  assert.equal((await pool.query("SELECT id FROM public.registrations WHERE phone=$1", [p])).rowCount, 2, "the same device reuses its own pending row");
});
