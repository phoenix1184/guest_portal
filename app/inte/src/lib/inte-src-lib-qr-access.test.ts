import assert from "node:assert/strict";
import test from "node:test";

import {
  createPairingCode,
  createQrAccessToken,
  getQrAccessDurationHours,
  qrAccessDisplayLabels,
  hashPairingCode,
  hashQrAccessToken,
  isQrAccessType,
  isValidPairingCode,
  normalizePairingCode,
  qrPairingAlphabet
} from "../../../prod/src/lib/prod-src-lib-qr-access.js";

test("creates a URL-safe QR token with 256 bits of randomness", () => {
  const token = createQrAccessToken();

  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(token, "base64url").length, 32);
});

test("erzeugt unterschiedliche QR-Tokens", () => {
  assert.notEqual(createQrAccessToken(), createQrAccessToken());
});

test("hashes QR tokens deterministically without returning plain text", () => {
  const token = "example-token";

  assert.equal(
    hashQrAccessToken(token),
    hashQrAccessToken(token)
  );

  assert.notEqual(hashQrAccessToken(token), token);
});

test("rejects empty QR tokens", () => {
  assert.throws(
    () => hashQrAccessToken("   "),
    /QR access token must not be empty/
  );
});

test("maps QR access types to the correct durations", () => {
  assert.equal(getQrAccessDurationHours("day"), 24);
  assert.equal(getQrAccessDurationHours("holiday"), 720);
  assert.equal(qrAccessDisplayLabels.day, "qr_day");
  assert.equal(qrAccessDisplayLabels.holiday, "qr_holiday");
  assert.equal(isQrAccessType("day"), true);
  assert.equal(isQrAccessType("holiday"), true);
  assert.equal(isQrAccessType("standard"), false);
});

test("creates valid pairing codes from the allowed alphabet", () => {
  const code = createPairingCode(4);

  assert.equal(code.length, 4);
  assert.equal(isValidPairingCode(code, 4), true);

  for (const character of code) {
    assert.equal(qrPairingAlphabet.includes(character), true);
  }
});

test("normalises pairing codes for CNA input", () => {
  assert.equal(normalizePairingCode(" nex7 "), "NEX7");
  assert.equal(normalizePairingCode(""), null);
  assert.equal(normalizePairingCode(undefined), null);
});

test("rejects invalid pairing codes", () => {
  assert.equal(isValidPairingCode("NEX7", 4), true);
  assert.equal(isValidPairingCode("NEX", 4), false);
  assert.equal(isValidPairingCode("NEX77", 4), false);
  assert.equal(isValidPairingCode("NEX0", 4), false);
  assert.equal(isValidPairingCode("NEXI", 4), false);
  assert.equal(isValidPairingCode("NEX-", 4), false);
});

test("rejects invalid pairing code lengths", () => {
  assert.throws(
    () => createPairingCode(0),
    /Pairing code length must be a positive safe integer/
  );

  assert.throws(
    () => isValidPairingCode("NEX7", 1.5),
    /Pairing code length must be a positive safe integer/
  );
});

test("hashes pairing codes deterministically without returning plain text", () => {
  const code = "NEX7";

  assert.equal(hashPairingCode(code), hashPairingCode(code));
  assert.notEqual(hashPairingCode(code), code);
});

test("rejects empty pairing codes when hashing", () => {
  assert.throws(
    () => hashPairingCode(" "),
    /Pairing code must not be empty/
  );
});
