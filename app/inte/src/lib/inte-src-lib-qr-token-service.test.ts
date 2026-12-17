import assert from "node:assert/strict";
import test from "node:test";

import {
  shouldExpireQrToken
} from "../../../prod/src/lib/prod-src-lib-qr-token-state.js";

const now = new Date("2026-08-29T10:00:00.000Z");

test("keeps non-expired available QR tokens active", () => {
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

test("expires available QR tokens exactly at the expiry time", () => {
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

test("expires reserved QR tokens through their pairing window", () => {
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

test("keeps reserved QR tokens active before the pairing window ends", () => {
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

test("does not expire terminal QR token states again", () => {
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
