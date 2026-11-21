import assert from "node:assert/strict";
import test from "node:test";

import {
  QrPairingUnavailableError
} from "../../../prod/src/lib/prod-src-lib-qr-pairing-errors.js";

test("stellt einen neutralen Fehler für nicht verfügbare QR-Pairings bereit", () => {
  const error = new QrPairingUnavailableError();

  assert.equal(
    error.message,
    "Dieser Zugangscode ist nicht verfügbar. Bitte wende dich an deinen Gastgeber."
  );
  assert.equal(error.name, "QrPairingUnavailableError");
});
