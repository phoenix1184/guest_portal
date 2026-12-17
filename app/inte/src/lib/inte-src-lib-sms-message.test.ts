import assert from "node:assert/strict";
import test from "node:test";
import { createSmsOtpMessage } from "../../../prod/src/lib/prod-src-lib-sms-message.js";

const input = {
  guestWifiSsid: "Test_WLAN",
  publicBaseUrl: "https://portal.example.com/",
  code: "482739",
  otpLength: 6
};

test("SMS message matches the requested wording and domain-bound final line", () => {
  assert.equal(createSmsOtpMessage(input),
    "Dein SMS-Code für Test_WLAN:\n\n482739\n\n@portal.example.com #482739");
});

test("SMS message uses supplied SSID and portal domain without hardcoded defaults", () => {
  assert.equal(createSmsOtpMessage({ ...input, guestWifiSsid: "Other_WLAN",
    publicBaseUrl: "https://guest.example.org/" }),
    "Dein SMS-Code für Other_WLAN:\n\n482739\n\n@guest.example.org #482739");
});

test("SMS message supports every configured code length", () => {
  for (const code of ["4827", "48273", "482739"]) {
    assert.equal(createSmsOtpMessage({ ...input, code, otpLength: code.length }),
      `Dein SMS-Code für Test_WLAN:\n\n${code}\n\n@portal.example.com #${code}`);
  }
});

test("SMS message trims outer whitespace consistently in both lines", () => {
  assert.equal(createSmsOtpMessage({ ...input, code: " 482739 " }), createSmsOtpMessage(input));
});

test("SMS message puts the code alone on its own line for easy copying", () => {
  const lines = createSmsOtpMessage(input).split("\n");
  assert.ok(lines.includes("482739"));
});

test("SMS message rejects invalid codes, missing digits and length mismatches", () => {
  for (const code of ["", "4827", "4827399", "ABCDEF", "NEX7K2",
    "000000", "111111", "010101", "48 739", "48\n739", "48-739"]) {
    assert.throws(() => createSmsOtpMessage({ ...input, code }), /SMS OTP/);
  }
  for (const otpLength of [3, 7, 4.5, NaN]) {
    assert.throws(() => createSmsOtpMessage({ ...input, otpLength }));
  }
});

test("SMS message enforces SSID byte length and rejects control characters", () => {
  for (const guestWifiSsid of ["", "   ", "x".repeat(33), "ü".repeat(17),
    "guest\nother", "guest\rother", "guest\tother",
    "guest\u0000other", "guest\u0085other", "guest\u2028other", "guest\u2029other"]) {
    assert.throws(() => createSmsOtpMessage({ ...input, guestWifiSsid }), /GUEST_WIFI_SSID/);
  }
  assert.ok(createSmsOtpMessage({ ...input, guestWifiSsid: "x".repeat(32) }).includes("x".repeat(32)));
  assert.ok(createSmsOtpMessage({ ...input, guestWifiSsid: "ü".repeat(16) }).includes("ü".repeat(16)));
});

test("SMS message rejects inappropriate AutoFill base URLs", () => {
  for (const publicBaseUrl of ["", "   ", "not-a-url", "http://portal.example.com",
    "https://localhost", "https://127.0.0.1", "https://[::1]",
    "https://portal.example.com:8443", "https://user:password@portal.example.com",
    "https://portal.example.com/?query=1", "https://portal.example.com/#fragment",
    "https://bad_host.example.com", "https://portal..example.com", "https://portal.example.com."]) {
    assert.throws(() => createSmsOtpMessage({ ...input, publicBaseUrl }), /PUBLIC_BASE_URL/);
  }
});

test("SMS AutoFill line contains only the canonical hostname, not the URL path", () => {
  assert.equal(createSmsOtpMessage({ ...input, publicBaseUrl: "https://PORTAL.EXAMPLE.COM:443/portal/" }),
    createSmsOtpMessage(input));
  const text = createSmsOtpMessage({ ...input, guestWifiSsid: " Test_WLAN " });
  assert.ok(text.startsWith("Dein SMS-Code für  Test_WLAN :"));
  assert.equal(text.split("\n").at(-1), "@portal.example.com #482739");
});

test("SMS message errors do not disclose rejected input values", () => {
  for (const [override, marker] of [
    [{ guestWifiSsid: "ssid-private-marker\n" }, "ssid-private-marker"],
    [{ publicBaseUrl: "https://private-user:private-password@portal.example.com" }, "private-password"],
    [{ code: "private-code-marker" }, "private-code-marker"]
  ] as const) {
    assert.throws(() => createSmsOtpMessage({ ...input, ...override }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(marker), false);
      return true;
    });
  }
});
