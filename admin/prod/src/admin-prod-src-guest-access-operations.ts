import { randomUUID } from "node:crypto";
import { pool } from "./admin-prod-src-db.js";
import { t } from "./admin-prod-src-i18n.js";

export async function getGuestAccessOperation(registrationId: number) {
  const result = await pool.query(`
    SELECT r.id AS registration_id, r.access_revoked_at, o.id AS operation_id,
           o.status, o.operation_type, o.attempt_count, o.last_error_code, o.completed_at
    FROM public.registrations r
    LEFT JOIN public.guest_access_operations o ON o.id=r.access_revocation_operation_id
    WHERE r.id=$1`, [registrationId]);
  return result.rows[0] ?? null;
}

export async function requestGuestAccessRevocation(
  registrationId: number, actor: string, idempotencyKey: string, retry: boolean, deleteGuest = false
) {
  const client = await pool.connect();
  let released = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [registrationId]);
    const registration = await client.query(
      "SELECT id, access_revocation_operation_id FROM public.registrations WHERE id=$1 FOR UPDATE",
      [registrationId]
    );
    if (!registration.rowCount) throw Object.assign(new Error(t("msg.registration_not_found")), { statusCode: 404 });
    const previousId = registration.rows[0].access_revocation_operation_id;
    let operationId: string;
    // The audit entry follows the locked operation, not the request flags: a retry of a deletion is a deletion.
    let isDelete = deleteGuest;
    let retryApplied = false;
    if (previousId) {
      operationId = previousId;
      const prior = await client.query(
        "SELECT operation_type FROM public.guest_access_operations WHERE id=$1 FOR UPDATE", [operationId]);
      if (prior.rows[0]?.operation_type === "delete_guest") isDelete = true;
      if (deleteGuest) {
        await client.query(`
          UPDATE public.guest_access_operations SET operation_type='delete_guest',status='pending',
            requested_by=$2,idempotency_key=$3,attempt_count=0,completed_at=NULL,
            next_attempt_at=NULL,claim_token=NULL,lease_until=NULL,last_error_code=NULL,updated_at=now()
          WHERE id=$1 AND operation_type<>'delete_guest'`, [operationId, actor, idempotencyKey]);
      }
      if (retry) {
        const reset = await client.query(`
          UPDATE public.guest_access_operations SET status='pending', attempt_count=0,
            next_attempt_at=NULL, claim_token=NULL, lease_until=NULL, last_error_code=NULL, updated_at=now()
          WHERE id=$1 AND status IN ('needs_review','retry_pending')`, [operationId]);
        retryApplied = reset.rowCount === 1;
      }
    } else {
      const reused = await client.query(
        "SELECT registration_id FROM public.guest_access_operations WHERE requested_by=$1 AND idempotency_key=$2",
        [actor, idempotencyKey]
      );
      if (reused.rowCount) throw Object.assign(new Error(t("msg.request_key_already_used")), { statusCode: 409 });
      operationId = randomUUID();
      await client.query(`
        INSERT INTO public.guest_access_operations(id,registration_id,requested_by,idempotency_key,operation_type)
        VALUES($1,$2,$3,$4,$5)`, [operationId, registrationId, actor, idempotencyKey,
                              deleteGuest ? "delete_guest" : "revoke_access"]);
      await client.query(`
        INSERT INTO public.guest_access_operation_targets
          (operation_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id)
        SELECT $1,id,device_id,mikrotik_username,mikrotik_user_id
        FROM public.hotspot_logins WHERE registration_id=$2`, [operationId, registrationId]);
      // Commit the activation denial BEFORE the worker starts any router changes.
      await client.query(`
        UPDATE public.registrations SET access_revoked_at=now(),
          access_revocation_operation_id=$2,status='cancelled',updated_at=now() WHERE id=$1`,
        [registrationId, operationId]);
      await client.query(`
        UPDATE public.email_otps SET consumed=true,consumed_at=now()
        WHERE registration_id=$1 AND consumed=false`, [registrationId]);
      // Keep consumed QR tokens and their registration/device links intact.
      // Their state constraint forbids changing consumed tokens to "revoked";
      // the permanent registration marker blocks every further activation.
      await client.query(`
        UPDATE public.qr_pairing_sessions SET status='cancelled',updated_at=now()
        WHERE claimed_registration_id=$1 AND status='claimed'`, [registrationId]);
    }
    // Cancel pending SMS codes for initial requests, retries and deletion upgrades.
    await client.query(`
      UPDATE public.sms_otp_challenges
      SET status='cancelled',updated_at=now()
      WHERE registration_id=$1 AND status='pending'`, [registrationId]);

    await client.query(`
      INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
      VALUES('authentik_user',$1,$2,'registration',$3,'success',$4::jsonb)`,
      [actor, isDelete ? "guest_deletion_requested" :
        retryApplied ? "guest_access_revocation_retry_requested" : "guest_access_revocation_requested",
       String(registrationId), JSON.stringify({ operationId })]);
    await client.query("COMMIT");
    // Free the connection before the read-back: with all pool slots busy it would otherwise time out
    // although the change is already stored.
    client.release();
    released = true;
    return await getGuestAccessOperation(registrationId);
  } catch (error) {
    if (!released) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (!released) client.release();
  }
}
