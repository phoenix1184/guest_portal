import assert from "node:assert/strict";
import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import test from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { SmsFlowError, type SmsRegistrationDeps } from "../../../prod/src/lib/prod-src-lib-sms-registration.js";
import { readSmsAllowedCountries } from "../../../prod/src/lib/prod-src-lib-sms-phone-policy.js";
import { smsRegistrationRoutes } from "../../../prod/src/routes/prod-src-routes-sms-registration.js";

const clientMac = "02:11:22:33:44:55";
const zeroCalls = { queries: 0, connections: 0, sends: 0, activations: 0, authorizations: 0 };
const sentinel = "PREFLIGHT_INTERNAL_ERROR_MUST_NOT_LEAK";

test("SMS HTTP privacy: registration success exposes only code-request fields for every purpose and delivery", async () => {
  const source = readFileSync("prod/src/routes/prod-src-routes-sms-registration.ts", "utf8");
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  for (const purpose of ["initial_registration", "additional_device"]) {
    for (const delivery of ["accepted", "uncertain"]) {
      const state = guardedDeps();
      const internal = { status: "ok", challengeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        registrationId: 21, deviceId: 31, purpose, codeLength: 6,
        expiresAt: new Date(Date.now() + 600000).toISOString(), delivery,
        privateMarker: "INTERNAL_SMS_RESULT_MUST_NOT_LEAK" };
      const exports: Record<string, any> = {};
      new Script(javascript).runInNewContext({ exports, module: { exports },
        require(name: string) {
          if (name === "../lib/prod-src-lib-i18n.js") return i18n;
          assert.equal(name, "../lib/prod-src-lib-sms-registration.js");
          return { requestSmsChallenge: async () => internal,
            verifySmsChallenge: async () => { throw new Error("Unexpected verification"); },
            SmsFlowError: class extends Error {} };
        }
      }, { timeout: 1000 });
      const app = Fastify({ logger: false });
      try {
        await app.register(exports.smsRegistrationRoutes(state.deps));
        const reply = await app.inject({ method: "POST", url: "/sms/register",
          payload: { phone: "+41791234567", clientMac } });
        assert.equal(reply.statusCode, 202, reply.body);
        assert.deepEqual(reply.json(), { status: "ok", challengeId: internal.challengeId,
          codeLength: 6, expiresAt: internal.expiresAt, delivery });
        for (const key of ["registrationId", "deviceId", "purpose", "privateMarker"]) {
          assert.equal(Object.hasOwn(reply.json(), key), false, key);
        }
        assert.equal(reply.body.includes(internal.privateMarker), false);
        assert.deepEqual(state.calls, zeroCalls);
      } finally { await app.close(); }
    }
  }
});
test("SMS HTTP privacy: business rejections are identical and private error data never leaks at any log level", async () => {
  const source = readFileSync("prod/src/routes/prod-src-routes-sms-registration.ts", "utf8");
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  for (const level of ["debug", "info", "warn", "error"]) {
    for (const reason of ["device_already_active", "device_limit_reached", "registration_inactive"] as const) {
      const state = guardedDeps();
      const logs: Record<string, unknown>[] = [];
      const error = new SmsFlowError(reason, 409, "PRIVATE_SMS_REJECTION_MUST_NOT_LEAK",
        { registrationId: 21, deviceId: 31, attemptsRemaining: 3 });
      const exports: Record<string, any> = {};
      new Script(javascript).runInNewContext({ exports, module: { exports },
        require(name: string) {
          if (name === "../lib/prod-src-lib-i18n.js") return i18n;
          assert.equal(name, "../lib/prod-src-lib-sms-registration.js");
          return { SmsFlowError, requestSmsChallenge: async () => { throw error; },
            verifySmsChallenge: async () => { throw new Error("Unexpected verification"); } };
        }
      }, { timeout: 1000 });
      const app = Fastify({ logger: { level, stream: {
        write(line: string) { logs.push(JSON.parse(line) as Record<string, unknown>); }
      } } });
      try {
        await app.register(exports.smsRegistrationRoutes(state.deps));
        const reply = await app.inject({ method: "POST", url: "/sms/register",
          payload: { phone: "+41791234567", clientMac } });
        assert.equal(reply.statusCode, 409, reply.body);
        assert.deepEqual(reply.json(), { status: "error",
          message: "Die Codeanforderung konnte nicht abgeschlossen werden. Bitte prüfe die Angaben oder verwende einen bereits erhaltenen SMS-Code." });
        assert.equal(reply.body.includes(error.message), false);
        assert.equal(JSON.stringify(logs).includes(error.message), false);
        if (level !== "error") assert.ok(logs.some(row => row.event === "guest_sms_registration_rejected" && row.reason === reason));
        assert.deepEqual(state.calls, zeroCalls);
      } finally { await app.close(); }
    }
  }
});
function guardedDeps(countries = "CH,DE,SE") {
  const calls = { ...zeroCalls };
  const pool = {
    async query() { calls.queries += 1; throw new Error(sentinel); },
    async connect() { calls.connections += 1; throw new Error(sentinel); }
  } as unknown as Pool;
  const deps: SmsRegistrationDeps = {
    pool,
    sms: {
      enabled: true, provider: { name: "seven", apiKey: "unit-test-only-token" }, sender: "PreflightTest",
      allowedCountries: readSmsAllowedCountries(countries),
      sendMaxPerDay: 60,
      otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5,
      resendCooldownSeconds: 60, sendMaxPerPhoneHour: 3,
      sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
      otpHmacSecret: "unit-test-preflight-key".padEnd(32, "x")
    },
    sender: { async send() { calls.sends += 1; throw new Error(sentinel); } },
    async authorizeDevice() { calls.authorizations += 1; },
    async activate() { calls.activations += 1; throw new Error(sentinel); },
    guestWifiSsid: "UnitTestGuest", publicBaseUrl: "https://portal.test.invalid",
    maxDevicesPerAccess: 0, locale: "de-CH"
  };
  return { deps, calls };
}

async function withPortal(countries: string, run: (app: FastifyInstance, state: ReturnType<typeof guardedDeps>) => Promise<void>) {
  const state = guardedDeps(countries);
  const app = Fastify({ logger: false });
  try {
    await app.register(smsRegistrationRoutes(state.deps));
    await run(app, state);
  } finally { await app.close(); }
}

test("SMS HTTP preflight: blocked countries and non-geographic numbers cause no DB, budget or send access", async () => {
  await withPortal("CH,DE,SE", async (app, state) => {
    for (const phone of ["+33612345678", "+12025550123", "+393351234567", "+80012345678"]) {
      const reply = await app.inject({ method: "POST", url: "/sms/register", payload: { phone, clientMac }, remoteAddress: "192.0.2.10" });
      assert.equal(reply.statusCode, 403, reply.body);
      assert.equal(reply.json().reason, "country_not_allowed");
      assert.equal(reply.body.includes(phone), false);
      assert.deepEqual(state.calls, zeroCalls);
    }
  });
});

test("SMS HTTP preflight: invalid lengths and valid non-mobile types are rejected before all side effects", async () => {
  await withPortal("CH,DE,SE", async (app, state) => {
    for (const phone of [
      "+4179123456", "+417912345678", "+4915", "+491512345678901",
      "+4670123456", "+467012345678", "+41446681800",
      "+41900123456", "+41800123456", "+4930123456", "+46812345678"
    ]) {
      const reply = await app.inject({ method: "POST", url: "/sms/register", payload: { phone, clientMac } });
      assert.equal(reply.statusCode, 400, reply.body);
      assert.equal(reply.json().reason, "input_invalid");
      assert.equal(reply.body.includes(phone), false);
      assert.deepEqual(state.calls, zeroCalls);
    }
  });
});

test("SMS HTTP preflight: malformed phone and MAC inputs never acquire a DB connection or send", async () => {
  await withPortal("CH,DE,SE", async (app, state) => {
    const inputs: Record<string, unknown>[] = [
      { phone: null, clientMac }, { phone: 12345, clientMac },
      { phone: {}, clientMac }, { phone: [], clientMac },
      { phone: "call +41791234567", clientMac },
      { phone: "+41791234567", clientMac: "invalid" },
      { phone: "+41791234567" }, { phone: "+41791234567", clientMac: [] }
    ];
    for (const payload of inputs) {
      const reply = await app.inject({ method: "POST", url: "/sms/register", payload });
      assert.equal(reply.statusCode, 400, reply.body);
      assert.equal(reply.json().reason, "input_invalid");
      assert.deepEqual(state.calls, zeroCalls);
    }
  });
});

test("SMS HTTP preflight: invalid optional fields stop before authorization, DB, budgets and SMS", async () => {
  await withPortal("CH,DE,SE", async (app, state) => {
    const invalid: Record<string, unknown>[] = [
      ...[null, 0, false, [], {}].map(fullName => ({ fullName })),
      ...[null, 0, 1, "false", "true", [], {}].map(isHolidayGuest => ({ isHolidayGuest })),
      { fullName: "N".repeat(201) }, { fullName: "  " + "N".repeat(201) + "  " },
      ...Array.from({ length: 33 }, (_, index) => ({
        fullName: "Before" + String.fromCharCode(index === 32 ? 127 : index) + "After"
      }))
    ];
    for (const fields of invalid) {
      const reply = await app.inject({ method: "POST", url: "/sms/register",
        payload: { phone: "+41791234567", clientMac, ...fields } });
      assert.equal(reply.statusCode, 400, reply.body);
      assert.equal(reply.json().reason, "input_invalid");
      assert.equal(reply.json().message, "Ungültige Registrierungsdaten. Bitte prüfe Name und Zugangsart.");
      assert.deepEqual(state.calls, zeroCalls);
    }
  });
});

test("SMS HTTP preflight: valid optional fields and exact name boundary reach only the guarded DB query", async () => {
  for (const fields of [
    {}, { fullName: "" }, { fullName: "   " }, { fullName: "  Zoë Müller  " },
    { fullName: "N".repeat(200) }, { fullName: "  " + "N".repeat(200) + "  " },
    { isHolidayGuest: false }, { isHolidayGuest: true }
  ]) {
    await withPortal("CH,DE,SE", async (app, state) => {
      const reply = await app.inject({ method: "POST", url: "/sms/register",
        payload: { phone: "+41791234567", clientMac, ...fields } });
      assert.equal(reply.statusCode, 503, reply.body);
      assert.equal(reply.json().reason, "temporarily_unavailable");
      assert.equal(reply.body.includes(sentinel), false);
      assert.deepEqual(state.calls, { ...zeroCalls, queries: 1, authorizations: 1 });
    });
  }
});

test("SMS HTTP preflight: configured countries and normalized valid numbers reach only the guarded first query", async () => {
  for (const [country, phone] of [
    ["CH", "0041 79 123 45 67"], ["DE", "+49 1512 3456789"],
    ["SE", "+46 70 123 45 67"], ["IT", "+39 335 1234567"],
    ["FR", "+33 6 12 34 56 78"], ["JP", "+81 90 1234 5678"],
    ["US", "+1 202 555 0123"], ["CA", "+1 416 555 0123"]
  ] as const) {
    await withPortal(country, async (app, state) => {
      const reply = await app.inject({ method: "POST", url: "/sms/register", payload: { phone, clientMac } });
      assert.equal(reply.statusCode, 503, reply.body);
      assert.equal(reply.json().reason, "temporarily_unavailable");
      assert.equal(reply.body.includes(sentinel), false);
      assert.equal(reply.body.includes(phone), false);
      assert.deepEqual(state.calls, { ...zeroCalls, queries: 1, authorizations: 1 });
    });
  }
});
