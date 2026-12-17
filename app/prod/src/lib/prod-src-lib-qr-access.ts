import { createHmac, randomBytes, randomInt } from "node:crypto";

import { sha256 } from "./prod-src-lib-token-crypto.js";

export const qrAccessTypes = ["day", "holiday"] as const;

export type QrAccessType = (typeof qrAccessTypes)[number];

export const qrAccessDurations: Record<QrAccessType, number> = {
  day: 24,
  holiday: 24 * 30
};

// Stored in qr_access_tokens.display_label: a language-neutral identifier, never shown as is.
// User-visible texts come from the catalogs (html.day_guest / html.holiday_guest).
export const qrAccessDisplayLabels: Record<QrAccessType, string> = {
  day: "qr_day",
  holiday: "qr_holiday"
};

export const qrPairingAlphabet =
  "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function isQrAccessType(
  value: string
): value is QrAccessType {
  return qrAccessTypes.includes(value as QrAccessType);
}

export function getQrAccessDurationHours(
  accessType: QrAccessType
): number {
  return qrAccessDurations[accessType];
}

export function createQrAccessToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashQrAccessToken(token: string): string {
  if (!token.trim()) {
    throw new Error("QR access token must not be empty.");
  }

  return sha256(token);
}

export function normalizePairingCode(
  value?: string
): string | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim().toUpperCase();

  return normalized || null;
}

export function isValidPairingCode(
  value: string,
  length: number
): boolean {
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new Error(
      "Pairing code length must be a positive safe integer."
    );
  }

  if (value.length !== length) {
    return false;
  }

  return [...value].every((character) =>
    qrPairingAlphabet.includes(character)
  );
}

export function createPairingCode(length: number): string {
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new Error(
      "Pairing code length must be a positive safe integer."
    );
  }

  let code = "";
  do {
    code = "";
    for (let index = 0; index < length; index += 1) {
      code += qrPairingAlphabet[randomInt(qrPairingAlphabet.length)];
    }
  } while (!/[2-9]/.test(code));

  return code;
}

function qrPairingKey(secret: string | undefined): Buffer {
  if (typeof secret !== "string" || !/^[a-fA-F0-9]{64}$/.test(secret)) {
    throw new Error("A valid application key is required for QR pairing.");
  }
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update("guest-portal:qr-pairing-key:v1", "utf8").digest();
}

export function hashPairingCode(
  code: string,
  secret = process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY
): string {
  if (typeof code !== "string" || !code.trim() || code.length > 128) {
    throw new Error("Pairing code must not be empty or oversized.");
  }
  return createHmac("sha256", qrPairingKey(secret))
    .update(JSON.stringify(["guest-portal:qr-pairing-hash:v1", code]), "utf8")
    .digest("hex");
}

// Reproduce a reserved code from its high-entropy token without storing plaintext.
// Different collision candidates are deterministic; callers must bound attempts.
export function derivePairingCode(
  rawToken: string,
  length: number,
  attempt: number,
  secret = process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY
): string {
  if (typeof rawToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(rawToken) ||
      !Number.isSafeInteger(length) || length < 4 || length > 6 ||
      !Number.isSafeInteger(attempt) || attempt < 0 || attempt >= 16) {
    throw new Error("Invalid QR pairing derivation parameters.");
  }
  const key = qrPairingKey(secret);
  const limit = 256 - (256 % qrPairingAlphabet.length);
  for (let nonce = 0; nonce < 128; nonce += 1) {
    const bytes = createHmac("sha256", key)
      .update(JSON.stringify(["guest-portal:qr-code:v1", rawToken, length, attempt, nonce]), "utf8")
      .digest();
    let code = "";
    for (const byte of bytes) {
      if (byte >= limit) continue;
      code += qrPairingAlphabet[byte % qrPairingAlphabet.length];
      if (code.length === length) break;
    }
    if (code.length === length && /[2-9]/.test(code)) return code;
  }
  throw new Error("QR pairing derivation exhausted its bounded attempts.");
}
