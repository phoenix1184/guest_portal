import assert from "node:assert/strict";
import test from "node:test";
import { qrPairingAlphabet } from "../../../prod/src/lib/prod-src-lib-qr-access.js";
import {
  createSmsOtp,
  hashSmsOtp,
  normalizeSmsOtp,
  smsOtpAlphabet,
  verifySmsOtp
} from "../../../prod/src/lib/prod-src-lib-sms-otp-crypto.js";

const testKey = "sms-otp-unit-test-only-key-000000000000";
const challengeId = "sms-unit-challenge-1";

test("SMS uses a digits-only alphabet, separate from the QR/e-mail alphabet", () => {
  assert.equal(smsOtpAlphabet, "0123456789");
  assert.notEqual(smsOtpAlphabet, qrPairingAlphabet);
  for (const character of "ABCXYZ") {
    assert.equal(smsOtpAlphabet.includes(character), false);
  }
});

test("SMS generates codes of every supported length", () => {
  for (const length of [4, 5, 6]) {
    for (let index = 0; index < 100; index += 1) {
      const code = createSmsOtp(length);
      assert.equal(code.length, length);
      assert.equal(normalizeSmsOtp(code, length), code);
      assert.match(code, /[2-9]/);
    }
  }
});

test("SMS rejects unsupported lengths", () => {
  for (const length of [-1, 0, 3, 7, 4.5, NaN, Infinity]) {
    assert.throws(() => createSmsOtp(length));
    assert.throws(() => normalizeSmsOtp("4827", length));
  }
});

test("SMS normalizes outer whitespace only and accepts digits only", () => {
  assert.equal(normalizeSmsOtp(" 4827 ", 4), "4827");
  assert.equal(normalizeSmsOtp("0000", 4), "0000");
  for (const value of [null, undefined, 1234, {}, [], "", "482", "48277",
    "48 7", "48-7", "48\n7", "ABCD", "NEX7", "abcd", "\uff14\uff18\uff12\uff17"]) {
    assert.equal(normalizeSmsOtp(value, 4), null);
  }
});

test("SMS HMAC verifies normalized codes for all supported lengths", () => {
  for (const code of ["4827", "48273", "482739"]) {
    const digest = hashSmsOtp(code, challengeId, testKey);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(verifySmsOtp(code, digest, challengeId, testKey, code.length), true);
    assert.equal(verifySmsOtp(` ${code} `, digest, challengeId, testKey, code.length), true);
    assert.equal(verifySmsOtp(code, digest.toUpperCase(), challengeId, testKey, code.length), true);
  }
});

test("SMS HMAC is bound to code, challenge and key", () => {
  const digest = hashSmsOtp("4827", challengeId, testKey);
  assert.equal(verifySmsOtp("4828", digest, challengeId, testKey, 4), false);
  assert.equal(verifySmsOtp("4827", digest, "sms-unit-challenge-2", testKey, 4), false);
  assert.equal(verifySmsOtp("4827", digest, challengeId, `${testKey}-other`, 4), false);
  assert.equal(verifySmsOtp("4827", digest, challengeId, testKey, 5), false);
});

test("SMS rejects malformed digests without a comparison error", () => {
  for (const digest of ["", "0", "0".repeat(63), "0".repeat(65), "g".repeat(64)]) {
    assert.equal(verifySmsOtp("4827", digest, challengeId, testKey, 4), false);
  }
  const validDigest = hashSmsOtp("4827", challengeId, testKey);
  assert.equal(verifySmsOtp(null, validDigest, challengeId, testKey, 4), false);
});

test("SMS hashing fails closed for invalid configuration or codes", () => {
  assert.throws(() => hashSmsOtp("4827", "", testKey));
  assert.throws(() => hashSmsOtp("4827", "   ", testKey));
  assert.throws(() => hashSmsOtp("4827", challengeId, "short"));
  assert.throws(() => hashSmsOtp("ABCD", challengeId, testKey));
  assert.throws(() => hashSmsOtp("482", challengeId, testKey));
});
