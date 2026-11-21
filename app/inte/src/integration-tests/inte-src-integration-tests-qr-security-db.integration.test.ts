import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { after, before } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { assertTestModeContract } from '../../../prod/src/lib/prod-src-lib-app-mode.js';
import { pairingBudgets } from '../../../prod/src/lib/prod-src-lib-qr-security-budget.js';
import { reserveOtpBudgets } from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import { claimQrPairing } from '../../../prod/src/lib/prod-src-lib-qr-pairing-claim.js';
import { QrPairingUnavailableError } from '../../../prod/src/lib/prod-src-lib-qr-pairing-errors.js';
import { hashPairingCode } from '../../../prod/src/lib/prod-src-lib-qr-access.js';

const contract = assertTestModeContract();
if (contract.database !== 'guest_portal_test' || contract.user !== 'guest_portal_test_runner' || !contract.host) {
  throw new Error('Unsafe QR test target');
}
before(async () => {
  const identity = await pool.query('SELECT current_database() AS db, current_user AS role');
  assert.deepEqual(identity.rows, [{ db: 'guest_portal_test', role: 'guest_portal_test_runner' }]);
});
after(async () => { await pool.end(); });

test('Parallel QR budgets allow five of eight, roll back denials and reset after expiry', { timeout: 30000 }, async () => {
  const budgets = pairingBudgets(randomBytes(32).toString('hex'), '198.51.100.11', '02:00:00:00:00:11', 5, 120);
  const keys = budgets.map(b => b.key);
  try {
    const settled = await Promise.allSettled(Array.from({ length: 8 }, () => reserveOtpBudgets(pool, budgets)));
    const results = settled.map(result => {
      assert.equal(result.status, 'fulfilled');
      return result.value;
    });
    assert.equal(results.filter(result => result.allowed).length, 5);
    assert.equal(results.filter(result => !result.allowed).length, 3);
    for (const result of results) {
      if (!result.allowed) assert.ok(result.retryAfter >= 1 && result.retryAfter <= 120);
    }
    const persisted = await pool.query('SELECT used FROM public.email_otp_security_budgets WHERE budget_key = ANY($1::text[])', [keys]);
    assert.equal(persisted.rows.length, 3);
    assert.ok(persisted.rows.every(row => row.used === 5));
    await pool.query("UPDATE public.email_otp_security_budgets SET expires_at = clock_timestamp() - interval '1 second' WHERE budget_key = ANY($1::text[])", [keys]);
    assert.deepEqual(await reserveOtpBudgets(pool, budgets), { allowed: true });
    const reset = await pool.query('SELECT used, expires_at > clock_timestamp() AS live FROM public.email_otp_security_budgets WHERE budget_key = ANY($1::text[])', [keys]);
    assert.equal(reset.rows.length, 3);
    assert.ok(reset.rows.every(row => row.used === 1 && row.live === true));
  } finally {
    await pool.query('DELETE FROM public.email_otp_security_budgets WHERE budget_key = ANY($1::text[])', [keys]);
  }
});

for (const attempts of [4, 5, 6]) {
  test(`QR session boundary ${attempts}/5 preserves application and database limits`, { timeout: 15000 }, async () => {
    const now = new Date();
    const expires = new Date(now.getTime() + 120000);
    const pairingCode = randomBytes(16).toString('hex');
    const token = await pool.query(
      `INSERT INTO public.qr_access_tokens (token_hash, access_type, access_duration_hours, status, display_label, expires_at, reserved_at, reservation_expires_at)
       VALUES ($1, 'day', 24, 'reserved', 'QR security regression', $2, $3, $2) RETURNING id`,
      [randomBytes(32).toString('hex'), expires, now]
    );
    const tokenId = token.rows[0].id;
    let sessionId: number | undefined;
    let registrationId: number | undefined;
    try {
      const insertSession = () => pool.query(
        `INSERT INTO public.qr_pairing_sessions (qr_access_token_id, pairing_code_hash, status, expires_at, attempt_count, max_attempts)
         VALUES ($1, $2, 'pending', $3, $4, 5) RETURNING id`,
        [tokenId, hashPairingCode(pairingCode), expires, attempts]
      );
      if (attempts > 5) {
        await assert.rejects(insertSession(), (error: unknown) => {
          assert.equal((error as { code?: string }).code, '23514');
          assert.equal((error as { constraint?: string }).constraint, 'qr_pairing_sessions_attempt_count_check');
          return true;
        });
        const absent = await pool.query('SELECT id FROM public.qr_pairing_sessions WHERE qr_access_token_id = $1', [tokenId]);
        assert.equal(absent.rows.length, 0);
        return;
      }
      const session = await insertSession();
      sessionId = session.rows[0].id;
      const input = { pairingCode, clientMac: '02:00:00:00:88:01', clientIp: '192.168.10.88', now };
      if (attempts < 5) {
        const claimed = await claimQrPairing(input);
        registrationId = claimed.registrationId;
        assert.equal(claimed.pairingSessionId, sessionId);
        assert.equal(claimed.qrAccessTokenId, tokenId);
        const state = await pool.query('SELECT status, claimed_registration_id, claimed_device_id FROM public.qr_pairing_sessions WHERE id = $1', [sessionId]);
        assert.deepEqual(state.rows, [{ status: 'claimed', claimed_registration_id: registrationId, claimed_device_id: claimed.deviceId }]);
      } else {
        const countsSql = 'SELECT (SELECT count(*) FROM public.registrations) AS registrations, (SELECT count(*) FROM public.registration_devices) AS devices, (SELECT count(*) FROM public.admin_audit_log) AS audits';
        const beforeCounts = await pool.query(countsSql);
        await assert.rejects(claimQrPairing(input), QrPairingUnavailableError);
        assert.deepEqual((await pool.query(countsSql)).rows, beforeCounts.rows);
        const state = await pool.query('SELECT status, attempt_count, claimed_registration_id, claimed_device_id FROM public.qr_pairing_sessions WHERE id = $1', [sessionId]);
        assert.deepEqual(state.rows, [{ status: 'pending', attempt_count: 5, claimed_registration_id: null, claimed_device_id: null }]);
        assert.deepEqual((await pool.query('SELECT status FROM public.qr_access_tokens WHERE id = $1', [tokenId])).rows, [{ status: 'reserved' }]);
      }
    } finally {
      if (sessionId !== undefined) {
        await pool.query("DELETE FROM public.admin_audit_log WHERE target_type = 'qrpairingsession' AND target_id = $1", [String(sessionId)]);
      }
      await pool.query('DELETE FROM public.qr_pairing_sessions WHERE qr_access_token_id = $1', [tokenId]);
      await pool.query('DELETE FROM public.qr_access_tokens WHERE id = $1', [tokenId]);
      if (registrationId !== undefined) {
        await pool.query('DELETE FROM public.registration_devices WHERE registration_id = $1', [registrationId]);
        await pool.query('DELETE FROM public.registrations WHERE id = $1', [registrationId]);
      }
    }
  });
}
