import assert from "node:assert/strict";
import test from "node:test";
import { resolveCaptiveStatus, type CapportDeps } from "../../../prod/src/lib/prod-src-lib-capport.js";

const ip = "192.168.10.20";
const mac = ["02", "AA", "BB", "CC", "DD", "01"].join(":");
function deps(over: Partial<CapportDeps> = {}) {
  const queried: string[] = [];
  const d: CapportDeps = {
    guestNetworkCidr: "192.168.10.0/24",
    publicBaseUrl: "https://portal.example.test",
    async findHostByAddress(a) { queried.push(a); return { address: ip, "mac-address": mac }; },
    async isDeviceActive() { return false; },
    ...over
  };
  return { d, queried };
}

test("capport: unknown device is captive and gets the portal URL with its own MAC", async () => {
  const { d } = deps();
  assert.deepEqual(await resolveCaptiveStatus(d, ip), {
    captive: true, "user-portal-url": `https://portal.example.test/?mac=${encodeURIComponent(mac)}`
  });
});

test("capport: active device is not captive and exposes no URL or MAC", async () => {
  const { d } = deps({ async isDeviceActive() { return true; } });
  assert.deepEqual(await resolveCaptiveStatus(d, `::ffff:${ip}`), { captive: false });
});

test("capport: foreign or missing IPs never reach the router", async () => {
  for (const source of [null, "", "203.0.113.5", "2001:db8::1", "192.168.10.20, 1.2.3.4"]) {
    const { d, queried } = deps();
    const body = await resolveCaptiveStatus(d, source);
    assert.equal(body.captive, true);
    assert.equal(body["user-portal-url"], "https://portal.example.test/");
    assert.deepEqual(queried, []);
  }
});

test("capport: router errors, missing host, mismatching IP or bad MAC fall back to plain portal URL", async () => {
  const cases: Array<Partial<CapportDeps>> = [
    { async findHostByAddress() { throw new Error("PRIVATE_ROUTER_ERROR"); } },
    { async findHostByAddress() { return null; } },
    { async findHostByAddress() { return { address: "192.168.10.99", "mac-address": mac }; } },
    { async findHostByAddress() { return { address: ip, "mac-address": "not-a-mac" }; } }
  ];
  for (const over of cases) {
    const body = await resolveCaptiveStatus(deps(over).d, ip);
    assert.deepEqual(body, { captive: true, "user-portal-url": "https://portal.example.test/" });
  }
});

test("capport: database failure while checking activity falls back to captive", async () => {
  const { d } = deps({ async isDeviceActive() { throw new Error("db down"); } });
  const body = await resolveCaptiveStatus(d, ip);
  assert.equal(body.captive, true);
  assert.equal(JSON.stringify(body).includes("db down"), false);
});

test("capport: active in the database but not authorized on the router stays captive", async () => {
  for (const authorized of ["false", false]) {
    const { d } = deps({
      async findHostByAddress() { return { address: ip, "mac-address": mac, authorized }; },
      async isDeviceActive() { return true; }
    });
    assert.equal((await resolveCaptiveStatus(d, ip)).captive, true);
  }
});

test("capport: active and authorized (or no flag from the router) is not captive", async () => {
  for (const authorized of ["true", true, undefined]) {
    const { d } = deps({
      async findHostByAddress() { return { address: ip, "mac-address": mac, authorized }; },
      async isDeviceActive() { return true; }
    });
    assert.deepEqual(await resolveCaptiveStatus(d, ip), { captive: false });
  }
});
