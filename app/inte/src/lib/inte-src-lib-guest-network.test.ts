import assert from "node:assert/strict";
import test from "node:test";

import {
  isIpv4InCidr,
  isValidIpv4,
  parseIpv4Cidr
} from "../../../prod/src/lib/prod-src-lib-guest-network.js";

test("recognises valid IPv4 addresses", () => {
  assert.equal(isValidIpv4("192.168.10.100"), true);
  assert.equal(isValidIpv4("0.0.0.0"), true);
  assert.equal(isValidIpv4("255.255.255.255"), true);
});

test("rejects invalid IPv4 addresses", () => {
  assert.equal(isValidIpv4("192.168.10"), false);
  assert.equal(isValidIpv4("192.168.10.256"), false);
  assert.equal(isValidIpv4("192.168.10.-1"), false);
  assert.equal(isValidIpv4("192.168.10.foo"), false);
  assert.equal(isValidIpv4(""), false);
  assert.equal(isValidIpv4(undefined), false);
});

test("parses the guest network CIDR", () => {
  const cidr = parseIpv4Cidr("192.168.10.0/24");

  assert.equal(cidr.address, "192.168.10.0");
  assert.equal(cidr.prefixLength, 24);
});

test("recognises addresses inside and outside the guest network", () => {
  const cidr = parseIpv4Cidr("192.168.10.0/24");

  assert.equal(isIpv4InCidr("192.168.10.1", cidr), true);
  assert.equal(isIpv4InCidr("192.168.10.100", cidr), true);
  assert.equal(isIpv4InCidr("192.168.10.255", cidr), true);

  assert.equal(isIpv4InCidr("192.168.11.1", cidr), false);
  assert.equal(isIpv4InCidr("198.51.100.40", cidr), false);
  assert.equal(isIpv4InCidr("203.0.113.3", cidr), false);
  assert.equal(isIpv4InCidr("not-an-ip", cidr), false);
});

test("supports edge-case CIDRs", () => {
  const singleHost = parseIpv4Cidr("192.168.10.30/32");

  assert.equal(isIpv4InCidr("192.168.10.30", singleHost), true);
  assert.equal(isIpv4InCidr("192.168.10.31", singleHost), false);

  const allIpv4 = parseIpv4Cidr("0.0.0.0/0");

  assert.equal(isIpv4InCidr("192.168.10.30", allIpv4), true);
  assert.equal(isIpv4InCidr("203.0.113.3", allIpv4), true);
});

test("rejects invalid CIDRs", () => {
  for (const value of [
    "",
    "192.168.10.0",
    "192.168.10.0/",
    "192.168.10.0/33",
    "192.168.10.0/-1",
    "192.168.10.999/24",
    "not-a-cidr/24",
    "192.168.10.0/24/1"
  ]) {
    assert.throws(
      () => parseIpv4Cidr(value),
      /Guest network CIDR/
    );
  }
});
