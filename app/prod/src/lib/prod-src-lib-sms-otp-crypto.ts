import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
// SMS codes are digits only (unlike e-mail/QR codes) so iOS/Android can offer them
// for AutoFill and "copy code". Brute force stays bounded by attempt and send limits.
export const smsOtpAlphabet = "0123456789";

function assertLength(length: number): void {
  if (!Number.isSafeInteger(length) || length < 4 || length > 6) {
    throw new Error("SMS OTP length must be between 4 and 6.");
  }
}

export function normalizeSmsOtp(value: unknown, length: number): string | null {
  assertLength(length);
  if (typeof value !== "string") return null;
  const code = value.trim();
  if (code.length !== length) return null;
  return [...code].every((character) => smsOtpAlphabet.includes(character))
    ? code
    : null;
}

export function createSmsOtp(length: number): string {
  assertLength(length);
  let code = "";
  do {
    code = "";
    for (let index = 0; index < length; index += 1) {
      code += smsOtpAlphabet[randomInt(smsOtpAlphabet.length)];
    }
  } while (!/[2-9]/.test(code));
  return code;
}

export function hashSmsOtp(
  code: string,
  challengeId: string,
  secret: string
): string {
  const normalized = normalizeSmsOtp(code, code.length);
  if (!normalized) throw new Error("Invalid SMS OTP.");
  if (typeof challengeId !== "string" || !challengeId.trim()) {
    throw new Error("SMS OTP challenge ID is required.");
  }
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("SMS OTP HMAC secret must contain at least 32 bytes.");
  }
  return createHmac("sha256", secret)
    .update(JSON.stringify(["guest-portal:sms-otp:v1", challengeId, normalized]))
    .digest("hex");
}

export function verifySmsOtp(
  value: unknown,
  expectedHash: string,
  challengeId: string,
  secret: string,
  length: number
): boolean {
  const code = normalizeSmsOtp(value, length);
  if (!code || typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    return false;
  }
  const actual = Buffer.from(hashSmsOtp(code, challengeId, secret), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return timingSafeEqual(actual, expected);
}
