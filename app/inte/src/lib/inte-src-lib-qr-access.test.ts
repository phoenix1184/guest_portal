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

test("erzeugt einen URL-sicheren QR-Token mit 256 Bit Zufall", () => {
  const token = createQrAccessToken();

  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(token, "base64url").length, 32);
});

test("erzeugt unterschiedliche QR-Tokens", () => {
  assert.notEqual(createQrAccessToken(), createQrAccessToken());
});

test("hasht QR-Tokens deterministisch ohne Klartext-Rückgabe", () => {
  const token = "example-token";

  assert.equal(
    hashQrAccessToken(token),
    hashQrAccessToken(token)
  );

  assert.notEqual(hashQrAccessToken(token), token);
});

test("lehnt leere QR-Tokens ab", () => {
  assert.throws(
    () => hashQrAccessToken("   "),
    /QR access token must not be empty/
  );
});

test("ordnet QR-Zugangsarten den korrekten Laufzeiten zu", () => {
  assert.equal(getQrAccessDurationHours("day"), 24);
  assert.equal(getQrAccessDurationHours("holiday"), 720);
  assert.equal(qrAccessDisplayLabels.day, "qr_day");
  assert.equal(qrAccessDisplayLabels.holiday, "qr_holiday");
  assert.equal(isQrAccessType("day"), true);
  assert.equal(isQrAccessType("holiday"), true);
  assert.equal(isQrAccessType("standard"), false);
});

test("erzeugt gültige Pairing-Codes aus dem erlaubten Alphabet", () => {
  const code = createPairingCode(4);

  assert.equal(code.length, 4);
  assert.equal(isValidPairingCode(code, 4), true);

  for (const character of code) {
    assert.equal(qrPairingAlphabet.includes(character), true);
  }
});

test("normalisiert Pairing-Codes für die CNA-Eingabe", () => {
  assert.equal(normalizePairingCode(" nex7 "), "NEX7");
  assert.equal(normalizePairingCode(""), null);
  assert.equal(normalizePairingCode(undefined), null);
});

test("lehnt unzulässige Pairing-Codes ab", () => {
  assert.equal(isValidPairingCode("NEX7", 4), true);
  assert.equal(isValidPairingCode("NEX", 4), false);
  assert.equal(isValidPairingCode("NEX77", 4), false);
  assert.equal(isValidPairingCode("NEX0", 4), false);
  assert.equal(isValidPairingCode("NEXI", 4), false);
  assert.equal(isValidPairingCode("NEX-", 4), false);
});

test("lehnt ungültige Pairing-Code-Längen ab", () => {
  assert.throws(
    () => createPairingCode(0),
    /Pairing code length must be a positive safe integer/
  );

  assert.throws(
    () => isValidPairingCode("NEX7", 1.5),
    /Pairing code length must be a positive safe integer/
  );
});

test("hasht Pairing-Codes deterministisch ohne Klartext-Rückgabe", () => {
  const code = "NEX7";

  assert.equal(hashPairingCode(code), hashPairingCode(code));
  assert.notEqual(hashPairingCode(code), code);
});

test("lehnt leere Pairing-Codes beim Hashing ab", () => {
  assert.throws(
    () => hashPairingCode(" "),
    /Pairing code must not be empty/
  );
});
