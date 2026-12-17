import { randomUUID } from "node:crypto";
import { pool } from "../db/prod-src-db-index.js";

export const expiredRegistrationQuery = `
WITH deadlines AS (
  SELECT r.id, COALESCE(
    GREATEST(r.expires_at,
      (SELECT MAX(h.ends_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id)),
    r.verified_at+make_interval(hours=>r.access_duration_hours),
    GREATEST(
      (SELECT MAX(otp.expires_at) FROM public.email_otps otp WHERE otp.registration_id=r.id),
      (SELECT MAX(sms.expires_at) FROM public.sms_otp_challenges sms WHERE sms.registration_id=r.id)
    )
  ) AS deadline FROM public.registrations r
)
`;

export async function loadExpiredRegistrations() {
  return (await pool.query(`${expiredRegistrationQuery}
    SELECT d.id,d.deadline FROM deadlines d
    JOIN public.registrations r ON r.id=d.id
    LEFT JOIN public.guest_access_operations o ON o.id=r.access_revocation_operation_id
    WHERE d.deadline<=now() AND (
      r.access_revocation_operation_id IS NULL OR
      (o.operation_type='revoke_access' AND o.status='succeeded'
        AND d.deadline<=now()-interval '10 days')
    ) ORDER BY d.deadline,d.id LIMIT 200`)).rows;
}

export async function queueExpiredRegistration(registrationId: number): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS locked", [registrationId]);
    if (!lock.rows[0].locked) { await client.query("ROLLBACK"); return false; }
    const registration = await client.query(
      "SELECT access_revocation_operation_id FROM public.registrations WHERE id=$1 FOR UPDATE", [registrationId]);
    const expired = await client.query(`${expiredRegistrationQuery}
      SELECT id,deadline,deadline<=now()-interval '10 days' AS retention_due
      FROM deadlines WHERE id=$1 AND deadline<=now()`, [registrationId]);
    if (!registration.rowCount || !expired.rowCount) { await client.query("ROLLBACK"); return false; }
    const retentionDue = expired.rows[0].retention_due === true;
    // One key per expiry cycle: a reactivated guest expires again with a later deadline and must not hit the unique key of the first cycle.
    const cycleKey = `expiry:${registrationId}:${new Date(expired.rows[0].deadline).toISOString()}`;
    const operationType = retentionDue ? "delete_guest" : "revoke_access";
    let operationId: string = registration.rows[0].access_revocation_operation_id;
    if (operationId) {
      const existing = await client.query("SELECT operation_type,status FROM public.guest_access_operations WHERE id=$1 FOR UPDATE",
        [operationId]);
      const operation = existing.rows[0];
      if (!operation) throw new Error("INVALID_OPERATION_REFERENCE");
      if (operation.operation_type === "delete_guest" || operation.status !== "succeeded" || !retentionDue) {
        await client.query("ROLLBACK"); return false;
      }
      await client.query(`
        UPDATE public.guest_access_operations SET operation_type='delete_guest',
          requested_by='system:expiry-cleanup',idempotency_key=$2,status='pending',
          attempt_count=0,completed_at=NULL,claim_token=NULL,lease_until=NULL,next_attempt_at=NULL,
          last_error_code=NULL,updated_at=now() WHERE id=$1`, [operationId, cycleKey]);
    } else {
      operationId = randomUUID();
      await client.query(`
        INSERT INTO public.guest_access_operations(id,registration_id,operation_type,requested_by,idempotency_key)
        VALUES($1,$2,$4,'system:expiry-cleanup',$3)`,
        [operationId, registrationId, cycleKey, operationType]);
      await client.query(`
        INSERT INTO public.guest_access_operation_targets
          (operation_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id)
        SELECT $1,id,device_id,mikrotik_username,mikrotik_user_id FROM public.hotspot_logins WHERE registration_id=$2`,
        [operationId, registrationId]);
    }
    await client.query(`
      UPDATE public.registrations SET access_revoked_at=COALESCE(access_revoked_at,now()),
        access_revocation_operation_id=$2,status='cancelled',expires_at=COALESCE(expires_at,$3::timestamptz),
        updated_at=now() WHERE id=$1`, [registrationId, operationId, expired.rows[0].deadline]);
    await client.query(`
      UPDATE public.email_otps SET consumed=true,consumed_at=now()
      WHERE registration_id=$1 AND consumed=false`, [registrationId]);
    await client.query(`
      UPDATE public.sms_otp_challenges SET status='cancelled',updated_at=now()
      WHERE registration_id=$1 AND status='pending'`, [registrationId]);
    await client.query(`
      UPDATE public.qr_pairing_sessions SET status='cancelled',updated_at=now()
      WHERE claimed_registration_id=$1 AND status='claimed'`, [registrationId]);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export const unusedExpiredTokensQuery = `
  SELECT q.id FROM public.qr_access_tokens q
  WHERE GREATEST(q.expires_at,q.reservation_expires_at)<=now()
    AND q.consumed_registration_id IS NULL AND q.consumed_device_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.qr_pairing_sessions s WHERE s.qr_access_token_id=q.id
      AND (s.claimed_registration_id IS NOT NULL OR s.claimed_device_id IS NOT NULL OR s.expires_at>now()))
  ORDER BY q.expires_at,q.id LIMIT 200
`;

export async function purgeExpiredArtifacts() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    const candidates = await client.query(`${unusedExpiredTokensQuery} FOR UPDATE OF q SKIP LOCKED`);
    const tokenIds: number[] = candidates.rows.map(row => row.id);
    let pairingSessions = 0;
    let qrTokens = 0;
    if (tokenIds.length) {
      const references = await client.query(`
        SELECT id FROM public.qr_pairing_sessions WHERE qr_access_token_id=ANY($1::int[])
          AND (claimed_registration_id IS NOT NULL OR claimed_device_id IS NOT NULL) FOR UPDATE`, [tokenIds]);
      if (references.rowCount) throw new Error("QR_GUEST_REFERENCE_CHANGED");
      pairingSessions = (await client.query(
        "DELETE FROM public.qr_pairing_sessions WHERE qr_access_token_id=ANY($1::int[])", [tokenIds])).rowCount ?? 0;
      // The production replacement FK is NO ACTION, not ON DELETE SET NULL.
      // Preserve other tokens while detaching pointers to tokens being purged.
      await client.query(`
        UPDATE public.qr_access_tokens SET replacement_token_id=NULL,updated_at=now()
        WHERE replacement_token_id=ANY($1::int[])`, [tokenIds]);
      qrTokens = (await client.query(
        "DELETE FROM public.qr_access_tokens WHERE id=ANY($1::int[])", [tokenIds])).rowCount ?? 0;
      await client.query(`
        UPDATE public.admin_audit_log SET metadata_json='{}'::jsonb
        WHERE target_type='qr_access_token' AND target_id=ANY($1::text[])`, [tokenIds.map(String)]);
    }
    const orphanSessions = await client.query(`
      DELETE FROM public.qr_pairing_sessions WHERE expires_at<=now()
        AND claimed_registration_id IS NULL AND claimed_device_id IS NULL`);
    pairingSessions += orphanSessions.rowCount ?? 0;
    // Keep the only expiry evidence for a pending registration until it has
    // actually been queued, including when the batch limit has been reached.
    const otps = (await client.query(`
      DELETE FROM public.email_otps otp WHERE otp.expires_at<=now() AND EXISTS (
        SELECT 1 FROM public.registrations r WHERE r.id=otp.registration_id AND
          (r.verified_at IS NOT NULL OR r.expires_at IS NOT NULL OR r.access_revoked_at IS NOT NULL)
      )`)).rowCount ?? 0;
    const smsChallenges = (await client.query(`
      DELETE FROM public.sms_otp_challenges WHERE id IN (
        SELECT sms.id FROM public.sms_otp_challenges sms
        WHERE sms.expires_at<=now() AND EXISTS (
          SELECT 1 FROM public.registrations r WHERE r.id=sms.registration_id AND
            (r.verified_at IS NOT NULL OR r.expires_at IS NOT NULL OR r.access_revoked_at IS NOT NULL)
        )
        ORDER BY sms.expires_at,sms.id LIMIT 1000 FOR UPDATE OF sms SKIP LOCKED
      )`)).rowCount ?? 0;
    const smsBudgets = (await client.query(`
      DELETE FROM public.sms_otp_security_budgets WHERE budget_key IN (
        SELECT budget_key FROM public.sms_otp_security_budgets
        WHERE expires_at<=now() ORDER BY expires_at,budget_key
        LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) AND expires_at<=now()`)).rowCount ?? 0;
    await client.query("COMMIT");
    return { qrTokens, pairingSessions, otps, smsChallenges, smsBudgets };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
