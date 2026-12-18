import { PublicHttpError } from "./prod-src-lib-http-errors.js";
import type { PoolClient, QueryResultRow } from 'pg';
import { pool } from '../db/prod-src-db-index.js';
import { config } from '../prod-src-config.js';
import type { ActivationClaim } from './prod-src-lib-guest-activation-claims.js';
import { t } from "./prod-src-lib-i18n.js";

type Operation = QueryResultRow & { id: string; mikrotik_username: string; mikrotik_user_id: string;
  password_ciphertext: string; password_iv: string; password_tag: string; profile: string;
  starts_at: Date; ends_at: Date; effective_ends_at: Date; device_status: string;
  client_mac: string; request_type: string; registration_method: string; confirmation_live: boolean };
type Login = QueryResultRow & { id: number; mikrotik_username: string; mikrotik_user_id: string | null;
  password_ciphertext: string | null; password_iv: string | null; password_tag: string | null;
  profile: string; starts_at: Date; ends_at: Date; active: boolean; live: boolean };
export type ActivationConnection = { status: 'ok'; message: string; registrationId: number;
  deviceId: number; profile: string; startsAt: string; endsAt: string };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const claimPredicate = `o.id=$1 AND o.registration_id=$2 AND o.device_id=$3
  AND o.status='running' AND o.claim_token=$4 AND o.lease_until>clock_timestamp()
  AND o.router_create_state='confirmed' AND o.mikrotik_user_id IS NOT NULL
  AND o.cancellation_requested_at IS NULL AND o.ends_at>clock_timestamp()
  AND r.status='verified' AND r.access_revoked_at IS NULL
  AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())`;
function values(claim: ActivationClaim): [string,number,number,string] {
  if (![claim.registrationId,claim.deviceId].every(value=>Number.isSafeInteger(value) && value>0 && value<=2147483647) ||
      !uuid.test(claim.operationId) || !uuid.test(claim.claimToken)) throw new Error('INVALID_ACTIVATION_CLAIM');
  return [claim.operationId,claim.registrationId,claim.deviceId,claim.claimToken];
}
async function transaction<T>(claim: ActivationClaim, run: (client: PoolClient, operation: Operation) => Promise<T>): Promise<T> {
  const parameters = values(claim);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[claim.registrationId]);
    const selected = await client.query<Operation>(`SELECT o.*,d.status AS device_status,d.client_mac,d.request_type,
      r.registration_method,LEAST(o.ends_at,COALESCE(r.expires_at,o.ends_at)) AS effective_ends_at,
      COALESCE(d.verified_at+make_interval(mins=>$5::integer)>clock_timestamp(),false) AS confirmation_live
      FROM public.guest_activation_operations o JOIN public.registrations r ON r.id=o.registration_id
      JOIN public.registration_devices d ON d.id=o.device_id AND d.registration_id=r.id
      WHERE ${claimPredicate} AND d.status IN ('verified','active') FOR UPDATE OF o,r,d`,
      [...parameters,config.access.verifiedActivationTtlMinutes]);
    const operation = selected.rows[0];
    if (!operation) throw new Error('STALE_ACTIVATION_CLAIM');
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(operation.client_mac) ||
        !/^\*[a-fA-F0-9]+$/.test(operation.mikrotik_user_id) || operation.mikrotik_user_id==='*0' ||
        !['initial','additional'].includes(operation.request_type) ||
        !['email','sms','qr'].includes(operation.registration_method)) throw new Error('INVALID_ACTIVATION_OWNER');
    if (operation.registration_method==='qr') {
      const qr = await client.query(`SELECT s.id FROM public.qr_pairing_sessions s
        JOIN public.qr_access_tokens t ON t.id=s.qr_access_token_id
        WHERE s.claimed_registration_id=$1 AND s.claimed_device_id=$2 AND s.status='claimed'
          AND s.claimed_client_mac=$3 AND t.status='consumed'
          AND t.consumed_registration_id=$1 AND t.consumed_device_id=$2 LIMIT 2`,
        [claim.registrationId,claim.deviceId,operation.client_mac]);
      if (qr.rows.length!==1) throw new Error('INVALID_QR_ACTIVATION_OWNER');
    }
    const result = await run(client,operation);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

// No router calls. A persisted account is not proof that its WLAN login succeeded.
export async function persistActivationAccess(claim: ActivationClaim): Promise<{ createdNow: boolean; activeDeviceCount: number }> {
  return transaction(claim,async (client,operation) => {
    const logins = await client.query<Login>(`SELECT *,ends_at>clock_timestamp() AS live
      FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$2 ORDER BY id FOR UPDATE`,
      [claim.registrationId,claim.deviceId]);
    const existing = logins.rows[0];
    const createdNow = !existing;
    if (existing) {
      if (logins.rows.length!==1 || operation.device_status!=='active' || !existing.active || !existing.live ||
          existing.mikrotik_username!==operation.mikrotik_username || existing.mikrotik_user_id!==operation.mikrotik_user_id ||
          existing.profile!==operation.profile || existing.password_ciphertext!==operation.password_ciphertext ||
          existing.password_iv!==operation.password_iv || existing.password_tag!==operation.password_tag ||
          existing.starts_at.getTime()!==operation.starts_at.getTime() || existing.ends_at<operation.effective_ends_at) {
        throw new Error('ACTIVATION_ACCESS_IDENTITY_MISMATCH');
      }
      await client.query('UPDATE public.hotspot_logins SET ends_at=LEAST(ends_at,$2::timestamptz) WHERE id=$1',
        [existing.id,operation.effective_ends_at]);
    } else {
      if (operation.device_status!=='verified' || !operation.confirmation_live) throw new Error('ACTIVATION_CONFIRMATION_EXPIRED');
      const parent = (await client.query(`SELECT
        EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1) AS prior_access,
        EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1 AND active=true AND ends_at>clock_timestamp()) AS live_access`,
        [claim.registrationId])).rows[0];
      if (parent.prior_access && !parent.live_access || operation.request_type==='additional' && !parent.live_access) {
        throw new Error('PARENT_ACCESS_EXPIRED');
      }
      const count = (await client.query("SELECT count(*)::integer AS count FROM public.registration_devices WHERE registration_id=$1 AND status='active'",
        [claim.registrationId])).rows[0].count as number;
      if (config.access.maxDevicesPerAccess>0 && count>=config.access.maxDevicesPerAccess) throw new PublicHttpError('device_limit_reached');
      const inserted = await client.query(`INSERT INTO public.hotspot_logins
        (registration_id,device_id,mikrotik_username,mikrotik_user_id,password_ciphertext,password_iv,password_tag,
         profile,login_method,active,starts_at,ends_at)
        SELECT o.registration_id,o.device_id,o.mikrotik_username,o.mikrotik_user_id,o.password_ciphertext,o.password_iv,o.password_tag,
          o.profile,CASE WHEN d.request_type='additional' THEN 'additional_device'
            WHEN r.registration_method='qr' THEN 'qr_pairing' WHEN r.registration_method='sms' THEN 'sms_otp' ELSE 'email_otp' END,
          true,o.starts_at,LEAST(o.ends_at,COALESCE(r.expires_at,o.ends_at))
        FROM public.guest_activation_operations o JOIN public.registrations r ON r.id=o.registration_id
        JOIN public.registration_devices d ON d.id=o.device_id AND d.registration_id=r.id
        WHERE ${claimPredicate} AND d.status='verified'
          AND d.verified_at+make_interval(mins=>$5::integer)>clock_timestamp() RETURNING id`,
        [...values(claim),config.access.verifiedActivationTtlMinutes]);
      if (inserted.rows.length!==1) throw new Error('STALE_ACTIVATION_CLAIM');
      const device = await client.query(`UPDATE public.registration_devices
        SET status='active',activated_at=COALESCE(activated_at,clock_timestamp()),updated_at=clock_timestamp()
        WHERE id=$1 AND registration_id=$2 AND status='verified' RETURNING id`,[claim.deviceId,claim.registrationId]);
      if (device.rows.length!==1) throw new Error('ACTIVATION_DEVICE_CHANGED');
    }
    const count = (await client.query("SELECT count(*)::integer AS count FROM public.registration_devices WHERE registration_id=$1 AND status='active'",
      [claim.registrationId])).rows[0].count as number;
    return { createdNow,activeDeviceCount:count };
  });
}

// Caller invokes only after a confirmed router login. QR audit remains a separate idempotent completion step.
export async function finishActivationOperation(claim: ActivationClaim): Promise<ActivationConnection> {
  return transaction(claim,async (client,operation) => {
    if (operation.device_status!=='active') throw new Error('ACTIVATION_ACCESS_NOT_PERSISTED');
    const access = await client.query<Login>(`SELECT *,ends_at>clock_timestamp() AS live
      FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$2 FOR UPDATE`,[claim.registrationId,claim.deviceId]);
    const login = access.rows[0];
    if (access.rows.length!==1 || !login || !login.active || !login.live ||
        login.mikrotik_username!==operation.mikrotik_username || login.mikrotik_user_id!==operation.mikrotik_user_id ||
        login.profile!==operation.profile || login.password_ciphertext!==operation.password_ciphertext ||
        login.password_iv!==operation.password_iv || login.password_tag!==operation.password_tag ||
        login.starts_at.getTime()!==operation.starts_at.getTime() || login.ends_at>operation.effective_ends_at) {
      throw new Error('ACTIVATION_ACCESS_IDENTITY_MISMATCH');
    }
    const finished = await client.query(`UPDATE public.guest_activation_operations o SET status='succeeded',
      claim_token=NULL,lease_until=NULL,next_attempt_at=NULL,last_error_code=NULL,
      completed_at=clock_timestamp(),updated_at=clock_timestamp()
      FROM public.registrations r WHERE r.id=o.registration_id AND ${claimPredicate}
        AND EXISTS (SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=o.registration_id
          AND h.device_id=o.device_id AND h.mikrotik_username=o.mikrotik_username AND h.active=true
          AND h.ends_at>clock_timestamp()) RETURNING o.id`,values(claim));
    if (finished.rows.length!==1) throw new Error('STALE_ACTIVATION_CLAIM');
    return { status:'ok',message:t("msg.wi_fi_access_activated"),registrationId:claim.registrationId,deviceId:claim.deviceId,
      profile:login.profile,startsAt:login.starts_at.toISOString(),endsAt:login.ends_at.toISOString() };
  });
}
