import assert from "node:assert/strict";
import test from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createSmsDeviceAuthorization } from "../../../prod/src/lib/prod-src-lib-sms-device-authorization.js";
import type { HotspotHostLookup } from "../../../prod/src/lib/prod-src-lib-qr-host-validation.js";
import type { SmsRegistrationDeps } from "../../../prod/src/lib/prod-src-lib-sms-registration.js";
import { smsRegistrationRoutes } from "../../../prod/src/routes/prod-src-routes-sms-registration.js";

const clientMac = "02:AA:BB:CC:DD:01";
const clientIp = "192.168.10.20";
const phone = "+41791234567";
const sentinel = "PRIVATE_SMS_AUTHORIZATION_ERROR";
const zeroCalls = { queries: 0, connections: 0, sends: 0, activations: 0, authorizations: 0, lookups: 0 };
type Lookup = HotspotHostLookup["findHotspotHost"];

function guardedDeps(lookup: Lookup = async () => ({ address: clientIp, "mac-address": clientMac })) {
  const calls = { ...zeroCalls };
  const authorize = createSmsDeviceAuthorization({
    guestNetworkCidr: "192.168.10.0/24",
    mikrotikClient: { async findHotspotHost(mac) { calls.lookups += 1; return lookup(mac); } }
  });
  const pool = {
    async query() { calls.queries += 1; throw new Error(sentinel); },
    async connect() { calls.connections += 1; throw new Error(sentinel); }
  } as unknown as Pool;
  const deps: SmsRegistrationDeps = {
    pool,
    sms: {
      enabled: true, provider: { name: "seven", apiKey: "unit-test-only-token" }, sender: "AuthTest", allowedCountries: ["CH"],
      sendMaxPerDay: 60,
      otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5, resendCooldownSeconds: 60,
      sendMaxPerPhoneHour: 3, sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, requestTimeoutMs: 10000,
      otpHmacSecret: "unit-test-device-authorization-key".padEnd(32, "x")
    },
    async authorizeDevice(input) { calls.authorizations += 1; await authorize(input); },
    sender: { async send() { calls.sends += 1; throw new Error(sentinel); } },
    async activate() { calls.activations += 1; throw new Error(sentinel); },
    guestWifiSsid: "UnitTestGuest", publicBaseUrl: "https://portal.test.invalid",
    maxDevicesPerAccess: 0, locale: "de-CH"
  };
  return { deps, calls };
}

async function withPortal(
  run: (app: FastifyInstance, state: ReturnType<typeof guardedDeps>) => Promise<void>,
  options: { lookup?: Lookup; trustProxy?: false | string[] } = {}
) {
  const state = guardedDeps(options.lookup);
  const app = Fastify({ logger: false, trustProxy: options.trustProxy ?? false });
  try {
    await app.register(smsRegistrationRoutes(state.deps));
    await run(app, state);
  } finally { await app.close(); }
}

test("SMS authorization HTTP: rejected router identities and router errors stop before DB, budgets and dispatch", async () => {
  for (const scenario of [
    { host: null, unavailable: false, status: 403 },
    { host: { address: clientIp, "mac-address": "02:AA:BB:CC:DD:02" }, unavailable: false, status: 403 },
    { host: { address: "192.168.10.21", "mac-address": clientMac }, unavailable: false, status: 403 },
    { host: { address: "203.0.113.5", "mac-address": clientMac }, unavailable: false, status: 403 },
    { host: null, unavailable: true, status: 503 }
  ]) {
    await withPortal(async (app, state) => {
      const reply = await app.inject({ method: "POST", url: "/sms/register", remoteAddress: clientIp, payload: { phone, clientMac } });
      assert.equal(reply.statusCode, scenario.status, reply.body);
      assert.equal(reply.json().reason, scenario.unavailable ? "temporarily_unavailable" : "device_not_authorized");
      for (const value of [sentinel, phone, clientMac, clientIp]) assert.equal(reply.body.includes(value), false);
      assert.deepEqual(state.calls, { ...zeroCalls, authorizations: 1, lookups: 1 });
    }, { lookup: async (mac) => {
      assert.equal(mac, clientMac);
      if (scenario.unavailable) throw new Error(sentinel);
      return scenario.host;
    } });
  }
});

test("SMS authorization HTTP: body IPs and forwarded headers from untrusted peers cannot grant permission", async () => {
  for (const configuredProxy of [false, true]) {
    await withPortal(async (app, state) => {
      const reply = await app.inject({
        method: "POST", url: "/sms/register", remoteAddress: "203.0.113.5",
        headers: { "x-forwarded-for": clientIp, "x-real-ip": clientIp, forwarded: `for=${clientIp}` },
        payload: { phone, clientMac, clientIp, sourceIp: clientIp }
      });
      assert.equal(reply.statusCode, 403, reply.body);
      assert.equal(reply.json().reason, "device_not_authorized");
      assert.deepEqual(state.calls, { ...zeroCalls, authorizations: 1 });
    }, { trustProxy: configuredProxy ? ["127.0.0.1/32"] : false });
  }
});

test("SMS authorization HTTP: an explicitly trusted proxy supplies the guest IP, then the guarded DB query stops the request", async () => {
  await withPortal(async (app, state) => {
    const reply = await app.inject({
      method: "POST", url: "/sms/register", remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": clientIp }, payload: { phone, clientMac }
    });
    assert.equal(reply.statusCode, 503, reply.body);
    assert.equal(reply.json().reason, "temporarily_unavailable");
    assert.equal(reply.body.includes(sentinel), false);
    assert.deepEqual(state.calls, { ...zeroCalls, authorizations: 1, lookups: 1, queries: 1 });
  }, { trustProxy: ["127.0.0.1/32"] });
});

test("SMS authorization HTTP: direct and IPv4-mapped guest IPs pass with a normalized MAC, without real downstream calls", async () => {
  for (const sourceIp of [clientIp, `::ffff:${clientIp}`]) {
    await withPortal(async (app, state) => {
      const reply = await app.inject({
        method: "POST", url: "/sms/register", remoteAddress: sourceIp,
        payload: { phone, clientMac: clientMac.toLowerCase().replaceAll(":", "-") }
      });
      assert.equal(reply.statusCode, 503, reply.body);
      assert.equal(reply.json().reason, "temporarily_unavailable");
      assert.equal(reply.body.includes(sentinel), false);
      assert.deepEqual(state.calls, { ...zeroCalls, authorizations: 1, lookups: 1, queries: 1 });
    });
  }
});

test("SMS authorization HTTP: missing and unexpectedly failing authorizers fail closed before DB or transport", async () => {
  for (const mode of ["missing", "throws"]) {
    await withPortal(async (app, state) => {
      if (mode === "missing") Reflect.deleteProperty(state.deps, "authorizeDevice");
      else state.deps.authorizeDevice = async () => { state.calls.authorizations += 1; throw new Error(sentinel); };
      const reply = await app.inject({ method: "POST", url: "/sms/register", remoteAddress: clientIp, payload: { phone, clientMac } });
      assert.equal(reply.statusCode, 503, reply.body);
      assert.equal(reply.json().reason, "temporarily_unavailable");
      assert.equal(reply.body.includes(sentinel), false);
      assert.deepEqual(state.calls, { ...zeroCalls, authorizations: mode === "missing" ? 0 : 1 });
    });
  }
});
