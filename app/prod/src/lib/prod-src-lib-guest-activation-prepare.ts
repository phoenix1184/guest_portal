import { PublicHttpError } from "./prod-src-lib-http-errors.js";
import { randomBytes, randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { pool } from '../db/prod-src-db-index.js';
import { config } from '../prod-src-config.js';
import { encryptCredential, decryptCredential } from './prod-src-lib-credential-crypto.js';

type Target = QueryResultRow & { registration_method: string; access_duration_hours: number;
  is_holiday_guest: boolean; expires_at: Date | null; device_status: string; request_type: string;
  confirmation_live: boolean; client_mac: string; checked_at: Date };
type ExistingLogin = QueryResultRow & { mikrotik_username: string; mikrotik_user_id: string | null;
  password_ciphertext: string | null; password_iv: string | null; password_tag: string | null;
  profile: string; starts_at: Date; ends_at: Date; active: boolean; live: boolean };

// Database only: returning an ID means preparation committed, not that WLAN activation succeeded.
export async function prepareGuestActivation(registrationId: number, deviceId: number): Promise<string> {
  if (![registrationId,deviceId].every(value=>Number.isSafeInteger(value) && value>0 && value<=2147483647)) {
    throw new Error('INVALID_ACTIVATION_TARGET');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[registrationId]);
    const targetResult = await client.query<Target>(`SELECT r.registration_method,r.access_duration_hours,
      r.is_holiday_guest,r.expires_at,d.status AS device_status,d.request_type,d.client_mac,
      COALESCE(d.verified_at+make_interval(mins=>$3::integer)>clock_timestamp(),false) AS confirmation_live,
      clock_timestamp() AS checked_at
      FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
      WHERE r.id=$1 AND d.id=$2 AND r.status='verified' AND r.access_revoked_at IS NULL
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND d.status IN ('verified','active') FOR UPDATE OF r,d`,
      [registrationId,deviceId,config.access.verifiedActivationTtlMinutes]);
    const target = targetResult.rows[0];
    if (!target || !['email','sms','qr'].includes(target.registration_method) ||
        !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(target.client_mac)) throw new Error('ACTIVATION_NOT_AUTHORIZED');
    if (target.registration_method==='qr') {
      const qr = await client.query(`SELECT s.id FROM public.qr_pairing_sessions s
        JOIN public.qr_access_tokens t ON t.id=s.qr_access_token_id
        WHERE s.claimed_registration_id=$1 AND s.claimed_device_id=$2 AND s.status='claimed'
          AND s.claimed_client_mac=$3 AND t.status='consumed'
          AND t.consumed_registration_id=$1 AND t.consumed_device_id=$2
          AND t.access_duration_hours=$4 AND t.access_type=$5 LIMIT 2`,
        [registrationId,deviceId,target.client_mac,target.access_duration_hours,target.is_holiday_guest?'holiday':'day']);
      if (qr.rows.length!==1 || target.access_duration_hours!==(target.is_holiday_guest?720:24)) {
        throw new Error('INVALID_QR_ACTIVATION_OWNER');
      }
    }
    const previous = await client.query<{ id: string; usable: boolean }>(`SELECT id,
      cancellation_requested_at IS NULL AND status NOT IN ('cleanup_pending','cancelled')
        AND ends_at>clock_timestamp() AS usable
      FROM public.guest_activation_operations WHERE registration_id=$1 AND device_id=$2 FOR UPDATE`,[registrationId,deviceId]);
    if (previous.rows[0]) {
      if (!previous.rows[0].usable) throw new Error('ACTIVATION_OPERATION_UNAVAILABLE');
      await client.query('COMMIT');
      return previous.rows[0].id;
    }
    const existingResult = await client.query<ExistingLogin>(`SELECT *,ends_at>clock_timestamp() AS live
      FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$2 ORDER BY id DESC LIMIT 1 FOR UPDATE`,[registrationId,deviceId]);
    const existing = existingResult.rows[0];
    let id = randomUUID();
    let username: string;
    let routerId: string | null = null;
    let encrypted: ReturnType<typeof encryptCredential>;
    let profile: string;
    let startsAt: Date;
    let endsAt: Date;
    let createState: 'not_started' | 'confirmed' = 'not_started';
    if (existing) {
      if (!existing.active || !existing.live || target.device_status!=='active' ||
          !existing.password_ciphertext || !existing.password_iv || !existing.password_tag ||
          !existing.mikrotik_user_id || !/^\*[a-fA-F0-9]+$/.test(existing.mikrotik_user_id) || existing.mikrotik_user_id==='*0') {
        throw new Error('EXISTING_ACTIVATION_REQUIRES_REVIEW');
      }
      const suffix = new RegExp(`^guest-${registrationId}-${deviceId}-([a-f0-9]{8})$`).exec(existing.mikrotik_username)?.[1];
      if (!suffix) throw new Error('ROUTER_IDENTITY_MISMATCH');
      id = suffix+id.slice(8);
      username = existing.mikrotik_username;
      routerId = existing.mikrotik_user_id;
      encrypted = { ciphertext: existing.password_ciphertext,iv: existing.password_iv,tag: existing.password_tag };
      try { decryptCredential(encrypted); } catch { throw new Error('EXISTING_ACTIVATION_REQUIRES_REVIEW'); }
      profile = existing.profile;
      startsAt = existing.starts_at;
      endsAt = existing.ends_at;
      createState = 'confirmed';
    } else {
      if (target.device_status!=='verified' || !target.confirmation_live ||
          !Number.isSafeInteger(target.access_duration_hours) || target.access_duration_hours<1 ||
          !['initial','additional'].includes(target.request_type)) throw new Error('ACTIVATION_NOT_AUTHORIZED');
      const access = (await client.query(`SELECT
        EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1) AS prior_access,
        EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1 AND active=true AND ends_at>clock_timestamp()) AS live_access`,[registrationId])).rows[0];
      if (access.prior_access && !access.live_access || target.request_type==='additional' && !access.live_access) {
        throw new Error('PARENT_ACCESS_EXPIRED');
      }
      if (config.access.maxDevicesPerAccess>0) {
        const reserved = (await client.query(`SELECT count(*)::integer AS count FROM public.registration_devices d
          WHERE d.registration_id=$1 AND (d.status='active' OR EXISTS (
            SELECT 1 FROM public.guest_activation_operations o WHERE o.registration_id=d.registration_id AND o.device_id=d.id
              AND o.cancellation_requested_at IS NULL AND o.status NOT IN ('cleanup_pending','cancelled')
              AND o.ends_at>clock_timestamp()))`,[registrationId])).rows[0].count as number;
        if (reserved>=config.access.maxDevicesPerAccess) throw new PublicHttpError('device_limit_reached');
      }
      const shared = (await client.query<{ starts_at: Date; ends_at: Date }>(`SELECT starts_at,ends_at FROM (
        SELECT starts_at,ends_at FROM public.hotspot_logins WHERE registration_id=$1 AND active=true AND ends_at>clock_timestamp()
        UNION ALL SELECT starts_at,ends_at FROM public.guest_activation_operations WHERE registration_id=$1
          AND cancellation_requested_at IS NULL AND status NOT IN ('cleanup_pending','cancelled') AND ends_at>clock_timestamp()
        ) windows ORDER BY ends_at ASC LIMIT 1`,[registrationId])).rows[0];
      startsAt = shared?.starts_at ?? target.checked_at;
      endsAt = shared?.ends_at ?? new Date(target.checked_at.getTime()+target.access_duration_hours*3600000);
      username = `guest-${registrationId}-${deviceId}-${id.replaceAll('-','').slice(0,8)}`;
      encrypted = encryptCredential(randomBytes(24).toString('base64url'));
      profile = target.is_holiday_guest?'holiday':config.mikrotik.hotspotProfile;
    }
    if (target.expires_at && target.expires_at<endsAt) endsAt = target.expires_at;
    if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(endsAt.getTime()) || endsAt<=startsAt ||
        typeof profile!=='string' || !profile.trim() || profile.length>128) throw new Error('INVALID_ACTIVATION_WINDOW');
    const inserted = await client.query<{ id: string }>(`INSERT INTO public.guest_activation_operations
      (id,registration_id,device_id,mikrotik_username,mikrotik_user_id,password_ciphertext,password_iv,password_tag,
       profile,starts_at,ends_at,router_create_state)
      SELECT $1::uuid,$2::integer,$3::integer,$4::text,$5::text,$6::text,$7::text,$8::text,
        $9::text,$10::timestamptz,$11::timestamptz,$12::text
      WHERE $11::timestamptz>clock_timestamp() AND EXISTS (
        SELECT 1 FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
        WHERE r.id=$2 AND d.id=$3 AND r.status='verified' AND r.access_revoked_at IS NULL
          AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
          AND ((d.status='verified' AND d.verified_at+make_interval(mins=>$13::integer)>clock_timestamp()) OR
            (d.status='active' AND EXISTS (SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id
              AND h.device_id=d.id AND h.mikrotik_username=$4 AND h.active=true AND h.ends_at>clock_timestamp())))
      ) RETURNING id`,[id,registrationId,deviceId,username,routerId,encrypted.ciphertext,encrypted.iv,encrypted.tag,
        profile,startsAt,endsAt,createState,config.access.verifiedActivationTtlMinutes]);
    if (inserted.rows.length!==1) throw new Error('ACTIVATION_NOT_AUTHORIZED');
    await client.query('COMMIT');
    return inserted.rows[0].id;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
