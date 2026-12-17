import { randomUUID } from 'node:crypto';
import type { PoolClient, QueryResultRow } from 'pg';
import { pool } from '../db/prod-src-db-index.js';
import { config } from '../prod-src-config.js';

export type ActivationClaim = { registrationId: number; deviceId: number; operationId: string; claimToken: string };
type Operation = QueryResultRow & { id: string; status: string; claim_token: string | null;
  cancellation_requested_at: Date | null; router_create_state: string; mikrotik_username: string;
  mikrotik_user_id: string | null; lease_live: boolean; retry_ready: boolean };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function ids(registrationId: number, deviceId: number): void {
  if (![registrationId,deviceId].every(value => Number.isSafeInteger(value) && value>0 && value<=2147483647)) {
    throw new Error('INVALID_ACTIVATION_TARGET');
  }
}
function validClaim(claim: ActivationClaim): void {
  ids(claim.registrationId,claim.deviceId);
  if (!uuid.test(claim.operationId) || !uuid.test(claim.claimToken)) throw new Error('INVALID_ACTIVATION_CLAIM');
}
async function transaction<T>(registrationId: number, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[registrationId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
async function eligible(client: PoolClient, registrationId: number, deviceId: number, operationId: string): Promise<boolean> {
  const result = await client.query(`SELECT o.id FROM public.guest_activation_operations o
    JOIN public.registrations r ON r.id=o.registration_id
    JOIN public.registration_devices d ON d.id=o.device_id AND d.registration_id=r.id
    WHERE r.id=$1 AND d.id=$2 AND o.id=$4
      AND r.status='verified' AND r.access_revoked_at IS NULL
      AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
      AND o.cancellation_requested_at IS NULL AND o.ends_at>clock_timestamp()
      AND ((d.status='verified' AND d.verified_at+make_interval(mins=>$3::integer)>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.device_id=d.id))
        OR (d.status='active' AND EXISTS (SELECT 1 FROM public.hotspot_logins h
          WHERE h.registration_id=r.id AND h.device_id=d.id AND h.mikrotik_username=o.mikrotik_username
            AND h.active=true AND h.ends_at>clock_timestamp())))
    FOR UPDATE OF r,d`,[registrationId,deviceId,config.access.verifiedActivationTtlMinutes,operationId]);
  return result.rows.length===1;
}

export async function claimActivationOperation(registrationId: number, deviceId: number): Promise<ActivationClaim | null> {
  ids(registrationId,deviceId);
  return transaction(registrationId,async client => {
    const result = await client.query<Operation>(`SELECT o.*,
      COALESCE(lease_until>clock_timestamp(),false) AS lease_live,
      (next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp()) AS retry_ready
      FROM public.guest_activation_operations o WHERE registration_id=$1 AND device_id=$2 FOR UPDATE`,[registrationId,deviceId]);
    const operation = result.rows[0];
    if (!operation) return null;
    if (operation.status==='running') {
      if (!operation.lease_live) await client.query(`UPDATE public.guest_activation_operations
        SET status='needs_review',claim_token=NULL,lease_until=NULL,completed_at=NULL,next_attempt_at=NULL,
          last_error_code='ACTIVATION_CLAIM_EXPIRED',updated_at=clock_timestamp() WHERE id=$1`,[operation.id]);
      return null;
    }
    if (!['prepared','retry_pending','succeeded'].includes(operation.status) || !operation.retry_ready ||
        operation.router_create_state==='outcome_unknown' ||
        !await eligible(client,registrationId,deviceId,operation.id)) return null;
    const claimToken = randomUUID();
    await client.query(`UPDATE public.guest_activation_operations SET status='running',claim_token=$2,
      lease_until=clock_timestamp()+interval '2 minutes',attempt_count=attempt_count+1,
      completed_at=NULL,next_attempt_at=NULL,last_error_code=NULL,updated_at=clock_timestamp() WHERE id=$1`,[operation.id,claimToken]);
    return { registrationId,deviceId,operationId: operation.id,claimToken };
  });
}

async function lockedClaim(client: PoolClient, claim: ActivationClaim): Promise<Operation> {
  const result = await client.query<Operation>(`SELECT o.*,
    COALESCE(lease_until>clock_timestamp(),false) AS lease_live
    FROM public.guest_activation_operations o
    WHERE id=$1 AND registration_id=$2 AND device_id=$3 FOR UPDATE`,[claim.operationId,claim.registrationId,claim.deviceId]);
  const operation = result.rows[0];
  if (!operation || operation.status!=='running' || operation.claim_token!==claim.claimToken || !operation.lease_live ||
      !await eligible(client,claim.registrationId,claim.deviceId,claim.operationId)) throw new Error('STALE_ACTIVATION_CLAIM');
  return operation;
}

// This commits before the caller is allowed to contact the router. Never call a router inside transaction().
export async function authorizeActivationRouterStep(claim: ActivationClaim, step: 'lookup' | 'create' | 'login'): Promise<void> {
  validClaim(claim);
  if (!['lookup','create','login'].includes(step)) throw new Error('INVALID_ACTIVATION_STEP');
  await transaction(claim.registrationId,async client => {
    const operation = await lockedClaim(client,claim);
    if (step==='create' && operation.router_create_state!=='not_started' ||
        step==='login' && operation.router_create_state!=='confirmed') throw new Error('UNSAFE_ACTIVATION_STEP');
    const updated = await client.query(`UPDATE public.guest_activation_operations
      SET router_create_state=CASE WHEN $3='create' THEN 'outcome_unknown' ELSE router_create_state END,
        updated_at=clock_timestamp()
      WHERE id=$1 AND claim_token=$2 AND status='running' AND lease_until>clock_timestamp() RETURNING id`,
      [claim.operationId,claim.claimToken,step]);
    if (updated.rows.length!==1) throw new Error('STALE_ACTIVATION_CLAIM');
  });
}

// Caller must verify the router record's ownership metadata before recording its identity.
export async function recordActivationRouterUser(claim: ActivationClaim, user: { id: string; username: string }): Promise<void> {
  validClaim(claim);
  if (!user || !/^\*[a-fA-F0-9]+$/.test(user.id) || user.id==='*0' || typeof user.username!=='string') {
    throw new Error('INVALID_ACTIVATION_ROUTER_USER');
  }
  await transaction(claim.registrationId,async client => {
    const operation = await lockedClaim(client,claim);
    if (operation.mikrotik_username!==user.username ||
        operation.mikrotik_user_id!==null && operation.mikrotik_user_id!==user.id) throw new Error('ROUTER_IDENTITY_MISMATCH');
    const updated = await client.query(`UPDATE public.guest_activation_operations
      SET router_create_state='confirmed',mikrotik_user_id=$3,updated_at=clock_timestamp()
      WHERE id=$1 AND claim_token=$2 AND status='running' AND lease_until>clock_timestamp() RETURNING id`,
      [claim.operationId,claim.claimToken,user.id]);
    if (updated.rows.length!==1) throw new Error('STALE_ACTIVATION_CLAIM');
  });
}

export async function deferActivationOperation(claim: ActivationClaim, errorCode: string): Promise<boolean> {
  validClaim(claim);
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(errorCode)) throw new Error('INVALID_ACTIVATION_ERROR_CODE');
  return transaction(claim.registrationId,async client => {
    const updated = await client.query(`UPDATE public.guest_activation_operations o SET
      status=CASE WHEN r.access_revoked_at IS NOT NULL OR o.cancellation_requested_at IS NOT NULL THEN 'cleanup_pending'
        WHEN o.router_create_state='outcome_unknown' OR o.lease_until<=clock_timestamp() THEN 'needs_review' ELSE 'retry_pending' END,
      cancellation_requested_at=CASE WHEN r.access_revoked_at IS NOT NULL
        THEN COALESCE(o.cancellation_requested_at,clock_timestamp()) ELSE o.cancellation_requested_at END,
      next_attempt_at=CASE WHEN r.access_revoked_at IS NULL AND o.cancellation_requested_at IS NULL
        AND o.router_create_state<>'outcome_unknown' AND o.lease_until>clock_timestamp()
        THEN clock_timestamp()+interval '5 seconds' ELSE NULL END,
      claim_token=NULL,lease_until=NULL,completed_at=NULL,last_error_code=$5,updated_at=clock_timestamp()
      FROM public.registrations r WHERE r.id=o.registration_id AND o.id=$1 AND o.registration_id=$2
        AND o.device_id=$3 AND o.status='running' AND o.claim_token=$4 RETURNING o.id`,
      [claim.operationId,claim.registrationId,claim.deviceId,claim.claimToken,errorCode]);
    return updated.rows.length===1;
  });
}
