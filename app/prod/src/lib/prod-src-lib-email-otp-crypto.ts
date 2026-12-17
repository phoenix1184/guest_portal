import { createHmac, timingSafeEqual } from 'node:crypto';
import { createPairingCode, qrPairingAlphabet } from './prod-src-lib-qr-access.js';

export type EmailOtpContext = {
  registrationId: number;
  deviceId: number;
  email: string;
  purpose: 'initial_registration' | 'additional_device';
  verifyTokenHash: string;
};

const format = /^email-hmac-v1\$[a-f0-9]{64}$/;

function assertContext(context: EmailOtpContext): void {
  if (!context || !Number.isSafeInteger(context.registrationId) || context.registrationId < 1 ||
      !Number.isSafeInteger(context.deviceId) || context.deviceId < 1 ||
      typeof context.email !== 'string' || !context.email || context.email.length > 320 ||
      context.email !== context.email.trim().toLowerCase() ||
      !['initial_registration', 'additional_device'].includes(context.purpose) ||
      typeof context.verifyTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(context.verifyTokenHash)) {
    throw new Error('Invalid email OTP context.');
  }
}

export function normalizeEmailOtp(value: unknown, length?: number): string | null {
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 4 || length > 6)) {
    throw new Error('Email OTP length must be between 4 and 6.');
  }
  if (typeof value !== 'string' || value.length > 32) return null;
  const code = value.trim().toUpperCase();
  if (code.length < 4 || code.length > 6 || (length !== undefined && code.length !== length)) return null;
  return [...code].every(character => qrPairingAlphabet.includes(character)) ? code : null;
}

export function createEmailOtp(length: number): string {
  if (!Number.isSafeInteger(length) || length < 4 || length > 6) {
    throw new Error('Email OTP length must be between 4 and 6.');
  }
  return createPairingCode(length);
}

export function hashEmailOtp(code: string, context: EmailOtpContext, secret: string): string {
  assertContext(context);
  const normalized = normalizeEmailOtp(code);
  if (!normalized) throw new Error('Invalid email OTP.');
  if (typeof secret !== 'string' || !/^[a-fA-F0-9]{64}$/.test(secret)) {
    throw new Error('Invalid email OTP key.');
  }
  const key = createHmac('sha256', Buffer.from(secret, 'hex'))
    .update('guest-portal:email-otp:key:v1').digest();
  const digest = createHmac('sha256', key).update(JSON.stringify([
    'guest-portal:email-otp:code:v1', context.registrationId, context.deviceId,
    context.email, context.purpose, context.verifyTokenHash, normalized
  ])).digest('hex');
  return 'email-hmac-v1$' + digest;
}

export function verifyEmailOtp(
  value: unknown, expected: unknown, context: EmailOtpContext, secret: string
): boolean {
  const code = normalizeEmailOtp(value);
  if (!code || typeof expected !== 'string' || !format.test(expected)) return false;
  const actual = hashEmailOtp(code, context, secret);
  return timingSafeEqual(
    Buffer.from(actual.slice('email-hmac-v1$'.length), 'hex'),
    Buffer.from(expected.slice('email-hmac-v1$'.length), 'hex')
  );
}
