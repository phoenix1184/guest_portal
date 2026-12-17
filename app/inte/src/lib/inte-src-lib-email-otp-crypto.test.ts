import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmailOtp, normalizeEmailOtp, hashEmailOtp, verifyEmailOtp, type EmailOtpContext } from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';
import { qrPairingAlphabet } from '../../../prod/src/lib/prod-src-lib-qr-access.js';

const key = 'ab'.repeat(32);
const context: EmailOtpContext = { registrationId: 1, deviceId: 2, email: 'guest@example.invalid', purpose: 'initial_registration', verifyTokenHash: 'cd'.repeat(32) };
const sample = 'NEX7K2';

test('Email OTP generation uses the QR alphabet, configured length and at least one digit', () => {
  for (const length of [4, 5, 6]) {
    for (let index = 0; index < 100; index++) {
      const code = createEmailOtp(length);
      assert.equal(code.length, length);
      assert.ok([...code].every(character => qrPairingAlphabet.includes(character)));
      assert.match(code, /[2-9]/);
      assert.doesNotMatch(code, /[01ILO]/);
      assert.equal(normalizeEmailOtp(code.toLowerCase(), length), code);
    }
  }
});

test('Email OTP validates configured lengths and rejects ambiguous or malformed input', () => {
  for (const length of [-1, 0, 3, 7, 4.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createEmailOtp(length));
    assert.throws(() => normalizeEmailOtp('NEX7', length));
  }
  assert.equal(normalizeEmailOtp(' nex7 ', 4), 'NEX7');
  assert.equal(normalizeEmailOtp('NEX7', 6), null);
  for (const value of [null, undefined, 123456, {}, [], '', 'NEX', 'NEX7K23', 'NE X7', 'NE-X7', 'NE\nX7', 'OOOO', 'IIII', 'LLLL', '0000', '1111', 'NEX7' + ' '.repeat(33)]) {
    assert.equal(normalizeEmailOtp(value), null);
  }
});

test('Email HMAC verifies all supported lengths, lowercase input and outer whitespace', () => {
  for (const code of ['NEX7', 'NEX7K', sample]) {
    const digest = hashEmailOtp(code, context, key);
    assert.match(digest, /^email-hmac-v1\$[a-f0-9]{64}$/);
    assert.equal(digest.length, 78);
    assert.equal(hashEmailOtp(code, context, key), digest);
    assert.equal(hashEmailOtp(` ${code.toLowerCase()} `, context, key), digest);
    assert.equal(verifyEmailOtp(code, digest, context, key), true);
    assert.equal(verifyEmailOtp(` ${code.toLowerCase()} `, digest, context, key), true);
  }
});

test('Email HMAC binds every context field, code and key', () => {
  const digest = hashEmailOtp(sample, context, key);
  const changes: Partial<EmailOtpContext>[] = [
    { registrationId: 3 }, { deviceId: 4 }, { email: 'other@example.invalid' },
    { purpose: 'additional_device' }, { verifyTokenHash: 'ef'.repeat(32) }
  ];
  for (const change of changes) assert.equal(verifyEmailOtp(sample, digest, { ...context, ...change }, key), false);
  assert.equal(verifyEmailOtp('NEX7K3', digest, context, key), false);
  assert.equal(verifyEmailOtp(sample, digest, context, 'ef'.repeat(32)), false);
  assert.equal(verifyEmailOtp(sample, digest, context, key.toUpperCase()), true);
});

test('Email HMAC supports additional-device requests', () => {
  const additional: EmailOtpContext = { ...context, purpose: 'additional_device' };
  const digest = hashEmailOtp(sample, additional, key);
  assert.equal(verifyEmailOtp(sample, digest, additional, key), true);
});

test('Email HMAC rejects malformed inputs and plaintext expected codes', () => {
  const digest = hashEmailOtp(sample, context, key);
  for (const value of [null, undefined, 123456, {}, [], '', 'NEX', 'NEX7K23', 'NE X7K', 'NE-X7K', 'OEX7K2', '1'.repeat(33)]) {
    assert.equal(verifyEmailOtp(value, digest, context, key), false);
  }
  for (const expected of [null, undefined, 123456, {}, '', sample, '123456', 'ab'.repeat(32), 'email-hmac-v2$' + 'ab'.repeat(32), 'email-hmac-v1$' + 'a'.repeat(63), 'email-hmac-v1$' + 'a'.repeat(65), 'email-hmac-v1$' + 'g'.repeat(64)]) {
    assert.equal(verifyEmailOtp(sample, expected, context, key), false);
  }
});

test('Email HMAC rejects invalid contexts instead of silently normalizing them', () => {
  const changes: Partial<EmailOtpContext>[] = [
    { registrationId: 0 }, { registrationId: 1.5 }, { registrationId: Number.MAX_SAFE_INTEGER + 1 },
    { deviceId: -1 }, { deviceId: NaN }, { email: '' }, { email: 'Guest@example.invalid' },
    { email: ' guest@example.invalid' }, { email: 'a'.repeat(321) },
    { purpose: 'invalid' as EmailOtpContext['purpose'] }, { verifyTokenHash: '' },
    { verifyTokenHash: 'CD'.repeat(32) }, { verifyTokenHash: 'g'.repeat(64) }
  ];
  const digest = hashEmailOtp(sample, context, key);
  for (const change of changes) {
    const invalid = { ...context, ...change };
    assert.throws(() => hashEmailOtp(sample, invalid, key));
    assert.throws(() => verifyEmailOtp(sample, digest, invalid, key));
  }
});

test('Email HMAC fails closed for invalid keys and code formats', () => {
  for (const invalidKey of ['', 'short', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) assert.throws(() => hashEmailOtp(sample, context, invalidKey));
  for (const code of ['', 'NEX', 'NEX7K23', 'NE X7K', 'OEX7K2']) assert.throws(() => hashEmailOtp(code, context, key));
});
