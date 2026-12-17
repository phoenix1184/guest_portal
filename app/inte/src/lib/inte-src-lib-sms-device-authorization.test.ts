import assert from "node:assert/strict";
import test from "node:test";
import {
  createSmsDeviceAuthorization, SmsDeviceAuthorizationError
} from "../../../prod/src/lib/prod-src-lib-sms-device-authorization.js";
import type { HotspotHostLookup } from "../../../prod/src/lib/prod-src-lib-qr-host-validation.js";

const clientMac = "02:AA:BB:CC:DD:01";
const clientIp = "192.168.10.20";
const guestNetworkCidr = "192.168.10.0/24";
type Host = Awaited<ReturnType<HotspotHostLookup["findHotspotHost"]>>;

function lookupReturning(host: unknown) {
  const queriedMacs: string[] = [];
  const mikrotikClient: HotspotHostLookup = {
    async findHotspotHost(mac) { queriedMacs.push(mac); return host as Host; }
  };
  return { mikrotikClient, queriedMacs };
}

async function expectBlocked(work: () => Promise<void>, reason: SmsDeviceAuthorizationError["reason"]) {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof SmsDeviceAuthorizationError);
    assert.equal(error.reason, reason);
    assert.equal(error.message.includes(clientMac), false);
    assert.equal(error.message.includes(clientIp), false);
    assert.equal(error.message.includes("PRIVATE_ROUTER_ERROR"), false);
    return true;
  });
}

test("SMS device authorization: matching guest IP and router MAC pass, including IPv4-mapped request IPs", async () => {
  for (const sourceIp of [clientIp, `::ffff:${clientIp}`, `::FFFF:${clientIp}`]) {
    const state = lookupReturning({ address: clientIp, "mac-address": clientMac });
    const authorize = createSmsDeviceAuthorization({ guestNetworkCidr, mikrotikClient: state.mikrotikClient });
    await authorize({ clientMac, clientIp: sourceIp });
    assert.deepEqual(state.queriedMacs, [clientMac]);
  }
});

test("SMS device authorization: missing, malformed and foreign source IPs are blocked before router lookup", async () => {
  const state = lookupReturning({ address: clientIp, "mac-address": clientMac });
  const authorize = createSmsDeviceAuthorization({ guestNetworkCidr, mikrotikClient: state.mikrotikClient });
  for (const sourceIp of [
    null, "", "203.0.113.5", "192.168.11.20", "127.0.0.1",
    "2001:db8::1", "192.168.10.999", "192.168.010.20",
    "192.168.10.20, 203.0.113.5", "::ffff:203.0.113.5"
  ]) {
    await expectBlocked(() => authorize({ clientMac, clientIp: sourceIp }), "device_not_authorized");
    assert.deepEqual(state.queriedMacs, []);
  }
});

test("SMS device authorization: malformed or non-normalized MACs are blocked before router lookup", async () => {
  const state = lookupReturning({ address: clientIp, "mac-address": clientMac });
  const authorize = createSmsDeviceAuthorization({ guestNetworkCidr, mikrotikClient: state.mikrotikClient });
  for (const mac of ["", "invalid", "02-AA-BB-CC-DD-01", "02:AA:BB:CC:DD", "02:GG:BB:CC:DD:01", clientMac.toLowerCase()]) {
    await expectBlocked(() => authorize({ clientMac: mac, clientIp }), "device_not_authorized");
    assert.deepEqual(state.queriedMacs, []);
  }
});

test("SMS device authorization: missing, malformed, foreign and mismatching router hosts never grant access", async () => {
  const hosts: unknown[] = [
    null, {}, [], "malformed",
    { address: clientIp },
    { address: clientIp, "mac-address": "02:AA:BB:CC:DD:02" },
    { address: clientIp, "mac-address": 123 },
    { address: "192.168.10.21", "mac-address": clientMac },
    { address: "203.0.113.5", "mac-address": clientMac },
    { address: "192.168.10.999", "mac-address": clientMac },
    { address: "", "mac-address": clientMac },
    { address: 123, "mac-address": clientMac }
  ];
  for (const host of hosts) {
    const state = lookupReturning(host);
    const authorize = createSmsDeviceAuthorization({ guestNetworkCidr, mikrotikClient: state.mikrotikClient });
    await expectBlocked(() => authorize({ clientMac, clientIp }), "device_not_authorized");
    assert.deepEqual(state.queriedMacs, [clientMac]);
  }
});

test("SMS device authorization: router errors fail closed without leaking original error content or retrying", async () => {
  let lookups = 0;
  const authorize = createSmsDeviceAuthorization({
    guestNetworkCidr,
    mikrotikClient: { async findHotspotHost() { lookups += 1; throw new Error(`PRIVATE_ROUTER_ERROR ${clientMac} ${clientIp}`); } }
  });
  await expectBlocked(() => authorize({ clientMac, clientIp }), "device_check_unavailable");
  assert.equal(lookups, 1);
});

test("SMS device authorization: each request rechecks router state instead of reusing an earlier permission", async () => {
  let address = clientIp;
  let lookups = 0;
  const authorize = createSmsDeviceAuthorization({
    guestNetworkCidr,
    mikrotikClient: {
      async findHotspotHost(mac) {
        lookups += 1;
        assert.equal(mac, clientMac);
        return { address, "mac-address": clientMac };
      }
    }
  });
  await authorize({ clientMac, clientIp });
  address = "192.168.10.21";
  await expectBlocked(() => authorize({ clientMac, clientIp }), "device_not_authorized");
  assert.equal(lookups, 2);
});

test("SMS device authorization: invalid guest network configuration fails before any router lookup", () => {
  const state = lookupReturning({ address: clientIp, "mac-address": clientMac });
  for (const cidr of ["", "not-a-network", "192.168.10.0/33", "2001:db8::/64"]) {
    assert.throws(() => createSmsDeviceAuthorization({ guestNetworkCidr: cidr, mikrotikClient: state.mikrotikClient }));
  }
  assert.deepEqual(state.queriedMacs, []);
});
