import assert from "node:assert/strict";
import test from "node:test";

import {
  shouldExpireQrToken
} from "../../../prod/src/lib/prod-src-lib-qr-token-state.js";

const now = new Date("2026-08-29T10:00:00.000Z");

test("lässt nicht abgelaufene verfügbare QR-Tokens aktiv", () => {
  assert.equal(
    shouldExpireQrToken(
      {
        status: "available",
        expiresAt: new Date("2026-08-29T10:00:01.000Z"),
        reservationExpiresAt: null
      },
      now
    ),
    false
  );
});

test("lässt verfügbare QR-Tokens genau am Ablaufzeitpunkt ablaufen", () => {
  assert.equal(
    shouldExpireQrToken(
      {
        status: "available",
        expiresAt: now,
        reservationExpiresAt: null
      },
      now
    ),
    true
  );
});

test("lässt reservierte QR-Tokens über ihr Pairing-Fenster ablaufen", () => {
  assert.equal(
    shouldExpireQrToken(
      {
        status: "reserved",
        expiresAt: new Date("2026-08-29T10:15:00.000Z"),
        reservationExpiresAt: now
      },
      now
    ),
    true
  );
});

test("lässt reservierte QR-Tokens vor Ende des Pairing-Fensters aktiv", () => {
  assert.equal(
    shouldExpireQrToken(
      {
        status: "reserved",
        expiresAt: new Date("2026-08-29T10:15:00.000Z"),
        reservationExpiresAt: new Date("2026-08-29T10:02:00.000Z")
      },
      now
    ),
    false
  );
});

test("läuft terminale QR-Token-Zustände nicht erneut ab", () => {
  for (const status of [
    "consumed",
    "expired",
    "revoked",
    "failed"
  ]) {
    assert.equal(
      shouldExpireQrToken(
        {
          status,
          expiresAt: now,
          reservationExpiresAt: now
        },
        now
      ),
      false
    );
  }
});
