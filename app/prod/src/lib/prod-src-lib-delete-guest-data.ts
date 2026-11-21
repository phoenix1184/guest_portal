import type { PoolClient } from "pg";
import { createHash } from "node:crypto";

export type AuthoritativeDeletionProof = Readonly<{
  operationId: string;
  claimToken: string;
  approvalId: string;
}>;

// Internal worker-only completion gate. A boolean flag is never sufficient.
// The worker must first fence the old job, quiesce producers and verify full router absence.
async function assertAuthoritativeDeletion(
  client: PoolClient, registrationId: number, actor: string, proof: AuthoritativeDeletionProof
): Promise<void> {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (!Number.isSafeInteger(registrationId) || registrationId < 1 || registrationId > 2147483647 ||
      typeof actor !== 'string' || !actor.trim() || actor.length > 256 || actor.startsWith('system:') ||
      !uuid.test(proof.operationId) || !uuid.test(proof.claimToken) || !/^[1-9][0-9]{0,18}$/.test(proof.approvalId)) {
    throw new Error('AUTHORITATIVE_DELETION_PROOF_INVALID');
  }
  const fingerprint = createHash('sha256').update(proof.claimToken).digest('hex');
  const approved = await client.query(`SELECT a.id FROM public.admin_audit_log a
    JOIN public.guest_access_operations o ON o.id=$2 AND o.registration_id=$1
    JOIN public.registrations r ON r.id=$1 AND r.access_revocation_operation_id=o.id
    WHERE a.id=$5::bigint AND a.actor_type='authentik_user' AND a.actor_id=$3
      AND a.action='guest_authoritative_deletion_confirmed' AND a.result='success'
      AND a.target_type='registration' AND a.target_id=$1::text
      AND a.occurred_at BETWEEN clock_timestamp()-interval '10 minutes' AND clock_timestamp()
      AND a.metadata_json->>'operationId'=o.id::text
      AND a.metadata_json->>'claimFingerprint'=$6
      AND a.metadata_json->>'executionState'='router_absence_confirmed'
      AND a.metadata_json->>'scope'='registration_and_router'
      AND a.metadata_json->>'confirmationText'=('REGISTRIERUNG '||$1::text||' ENDGÜLTIG LÖSCHEN')
      AND a.metadata_json->>'planDigest' ~ '^[a-f0-9]{64}$'
      AND (a.metadata_json->>'routerVerifiedAt')::timestamptz
        BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()
      AND r.access_revoked_at IS NOT NULL AND o.operation_type='delete_guest'
      AND o.status='running' AND o.requested_by=$3 AND o.claim_token=$4 AND o.lease_until>clock_timestamp()
    FOR UPDATE OF a,o,r`, [registrationId, proof.operationId, actor, proof.claimToken, proof.approvalId, fingerprint]);
  if (approved.rowCount !== 1) throw new Error('AUTHORITATIVE_DELETION_NOT_AUTHORIZED');
  const active = await client.query(`SELECT 1 FROM public.guest_activation_operations
    WHERE registration_id=$1 AND claim_token IS NOT NULL AND (lease_until IS NULL OR lease_until>clock_timestamp())
    UNION ALL SELECT 1 FROM public.guest_access_operations
      WHERE registration_id=$1 AND id<>$2 AND claim_token IS NOT NULL
        AND (lease_until IS NULL OR lease_until>clock_timestamp())
    UNION ALL SELECT 1 FROM public.guest_access_reactivations
      WHERE registration_id=$1 AND status IN ('pending','retry_pending') LIMIT 1`, [registrationId, proof.operationId]);
  if (active.rowCount) throw new Error('AUTHORITATIVE_DELETION_WORKER_NOT_QUIESCENT');
  const crossTargets = await client.query(`SELECT 1 FROM public.registration_devices d
    JOIN public.guest_access_operation_targets t ON t.device_id=d.id
    JOIN public.guest_access_operations o ON o.id=t.operation_id
    WHERE d.registration_id=$1 AND o.registration_id<>$1
    UNION ALL SELECT 1 FROM public.registration_devices d
      JOIN public.guest_access_reactivation_targets t ON t.device_id=d.id
      JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
      WHERE d.registration_id=$1 AND a.registration_id<>$1 LIMIT 1`, [registrationId]);
  if (crossTargets.rowCount) throw new Error('CROSS_REGISTRATION_REFERENCE');
  await client.query(`UPDATE public.admin_audit_log
    SET metadata_json=metadata_json||jsonb_build_object('executionState','database_finalizing')
    WHERE id=$1::bigint`, [proof.approvalId]);
}

// Caller holds the registration advisory lock and has freshly verified that
// its router users, sessions and cookies are absent. Everything here is atomic.
export async function deleteGuestData(
  client: PoolClient, registrationId: number, actor: string, authoritativeProof?: AuthoritativeDeletionProof
) {
  if (authoritativeProof) await assertAuthoritativeDeletion(client, registrationId, actor, authoritativeProof);
  // Never discard an in-flight/uncertain activation or an unverified router identity.
  const activations = await client.query(`
    SELECT a.id FROM public.guest_activation_operations a
    WHERE a.registration_id=$1 AND (
      a.status<>'succeeded' OR a.router_create_state<>'confirmed'
      OR a.cancellation_requested_at IS NOT NULL
      OR a.claim_token IS NOT NULL OR a.lease_until IS NOT NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.registrations r
        JOIN public.guest_access_operation_targets t
          ON t.operation_id=r.access_revocation_operation_id
        WHERE r.id=a.registration_id AND r.access_revoked_at IS NOT NULL
          AND t.device_id=a.device_id
          AND t.mikrotik_username=a.mikrotik_username
          AND t.mikrotik_user_id=a.mikrotik_user_id
      )
    ) LIMIT 1`, [registrationId]);
  if (activations.rowCount && !authoritativeProof) throw new Error("ACTIVATION_CLEANUP_UNVERIFIED");
  const devices = await client.query("SELECT id FROM public.registration_devices WHERE registration_id=$1", [registrationId]);
  const deviceIds: number[] = devices.rows.map(row => row.id);
  const crossLinks = await client.query(`
    SELECT 1 FROM public.hotspot_logins WHERE device_id=ANY($2::int[]) AND registration_id<>$1
    UNION ALL SELECT 1 FROM public.email_otps WHERE device_id=ANY($2::int[]) AND registration_id<>$1
    UNION ALL SELECT 1 FROM public.sms_otp_challenges
      WHERE (device_id=ANY($2::int[]) AND registration_id<>$1)
        OR (registration_id=$1 AND NOT (device_id=ANY($2::int[])))
    UNION ALL SELECT 1 FROM public.qr_access_tokens
      WHERE consumed_device_id=ANY($2::int[]) AND consumed_registration_id IS DISTINCT FROM $1
    UNION ALL SELECT 1 FROM public.qr_pairing_sessions
      WHERE claimed_device_id=ANY($2::int[]) AND claimed_registration_id IS DISTINCT FROM $1
    LIMIT 1`, [registrationId, deviceIds]);
  if (crossLinks.rowCount) throw new Error("CROSS_REGISTRATION_REFERENCE");
  const tokens = await client.query(`
    SELECT id FROM public.qr_access_tokens WHERE consumed_registration_id=$1 FOR UPDATE`, [registrationId]);
  const tokenIds: number[] = tokens.rows.map(row => row.id);
  await client.query(`
    DELETE FROM public.qr_pairing_sessions WHERE claimed_registration_id=$1
      OR claimed_device_id=ANY($2::int[]) OR qr_access_token_id=ANY($3::int[])`,
    [registrationId, deviceIds, tokenIds]);
  // Preserve the QR issuance/replacement chain, but remove guest-specific links
  // and labels. A consumed token must never become reusable after deleting a guest.
  await client.query(`
    UPDATE public.qr_access_tokens SET status='revoked',consumed_at=NULL,failed_at=NULL,
      consumed_registration_id=NULL,consumed_device_id=NULL,host_guest_name=NULL,updated_at=now()
    WHERE id=ANY($1::int[])`, [tokenIds]);
  if (actor === "system:expiry-cleanup") {
    await client.query(`
      UPDATE public.qr_access_tokens SET replacement_token_id=NULL,updated_at=now()
      WHERE replacement_token_id=ANY($1::int[])`, [tokenIds]);
    await client.query("DELETE FROM public.qr_access_tokens WHERE id=ANY($1::int[])", [tokenIds]);
  }
  await client.query("DELETE FROM public.email_otps WHERE registration_id=$1", [registrationId]);
  // Remove SMS challenges explicitly; security budgets remain independent of guest deletion.
  await client.query("DELETE FROM public.sms_otp_challenges WHERE registration_id=$1", [registrationId]);
  await client.query("DELETE FROM public.hotspot_logins WHERE registration_id=$1", [registrationId]);
  await client.query("DELETE FROM public.guest_activation_operations WHERE registration_id=$1", [registrationId]);
  await client.query("DELETE FROM public.registration_devices WHERE registration_id=$1", [registrationId]);
  await client.query(`
    UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1`,
    [registrationId]);
  await client.query(`
    DELETE FROM public.guest_access_operation_targets WHERE operation_id IN
      (SELECT id FROM public.guest_access_operations WHERE registration_id=$1)`, [registrationId]);
  await client.query("DELETE FROM public.guest_access_operations WHERE registration_id=$1", [registrationId]);
  const removed = await client.query("DELETE FROM public.registrations WHERE id=$1", [registrationId]);
  if (removed.rowCount !== 1) throw new Error("REGISTRATION_NOT_REMOVED");
  await client.query(`
    UPDATE public.admin_audit_log SET metadata_json='{}'::jsonb WHERE
      (target_type='registration' AND target_id=$1) OR
      (target_type='qr_access_token' AND target_id=ANY($2::text[]))`,
    [String(registrationId), tokenIds.map(String)]);
  // No guest name, email, MAC address, router identity or password is retained.
  await client.query(`
    INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
    VALUES($1,$2,$3,'registration',$4,'success',$5::jsonb)`,
    [actor === "system:expiry-cleanup" ? "system" : "authentik_user", actor,
     actor === "system:expiry-cleanup" ? "expired_guest_deleted" : authoritativeProof ? "guest_authoritative_deleted" : "guest_deleted",
     String(registrationId), JSON.stringify({ devicesRemoved: deviceIds.length, qrTokensRevoked: tokenIds.length,
       ...(authoritativeProof ? { operationId: authoritativeProof.operationId, approvalId: authoritativeProof.approvalId } : {}) })]);
}
