import type { ClientConfig, QueryConfig } from 'pg';
import { pool } from '../db/prod-src-db-index.js';
import { decryptCredential } from './prod-src-lib-credential-crypto.js';
import { prepareGuestActivation } from './prod-src-lib-guest-activation-prepare.js';
import { claimActivationOperation, authorizeActivationRouterStep, recordActivationRouterUser, deferActivationOperation, type ActivationClaim } from './prod-src-lib-guest-activation-claims.js';
import { persistActivationAccess, finishActivationOperation } from './prod-src-lib-guest-activation-persist.js';
import { orchestrateGuestActivation } from './prod-src-lib-guest-activation-orchestrator.js';
import { t } from "./prod-src-lib-i18n.js";

export type ActivationAccount = { id: string; username: string; profile: string };
export type ActivationRouter = {
  lookup(username: string): Promise<ActivationAccount[]>;
  create(input: { username: string; password: string; profile: string; limitUptime: string; comment: string }): Promise<ActivationAccount>;
  login(input: { macAddress: string; username: string; password: string }): Promise<void>;
};
type Context = { mikrotik_username: string; mikrotik_user_id: string | null; profile: string;
  password_ciphertext: string; password_iv: string; password_tag: string; client_mac: string;
  remaining_seconds: number; router_create_state: string; effective_ends_at: Date };

async function context(claim: ActivationClaim): Promise<Context> {
  // pool.query returns its connection before any router request is made.
  const result = await pool.query<Context>(`SELECT o.mikrotik_username,o.mikrotik_user_id,o.profile,
    o.password_ciphertext,o.password_iv,o.password_tag,o.router_create_state,d.client_mac,
    LEAST(o.ends_at,COALESCE(r.expires_at,o.ends_at)) AS effective_ends_at,
    floor(extract(epoch FROM (LEAST(o.ends_at,COALESCE(r.expires_at,o.ends_at))-clock_timestamp())))::integer AS remaining_seconds
    FROM public.guest_activation_operations o JOIN public.registrations r ON r.id=o.registration_id
    JOIN public.registration_devices d ON d.id=o.device_id AND d.registration_id=r.id
    WHERE o.id=$1 AND o.registration_id=$2 AND o.device_id=$3 AND o.claim_token=$4
      AND o.status='running' AND o.lease_until>clock_timestamp()
      AND o.cancellation_requested_at IS NULL AND r.access_revoked_at IS NULL
      AND r.status='verified' AND d.status IN ('verified','active')`,
    [claim.operationId,claim.registrationId,claim.deviceId,claim.claimToken]);
  const row = result.rows[0];
  if (!row || !(row.effective_ends_at instanceof Date) || !Number.isFinite(row.effective_ends_at.getTime()) || row.remaining_seconds<1) throw new Error('STALE_ACTIVATION_CLAIM');
  if (!new RegExp(`^guest-${claim.registrationId}-${claim.deviceId}-[a-f0-9]{8}$`).test(row.mikrotik_username) ||
      !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(row.client_mac)) throw new Error('INVALID_ACTIVATION_OWNER');
  return row;
}
function validate(account: ActivationAccount, expected: Context): ActivationAccount {
  if (!account || !/^\*[a-fA-F0-9]+$/.test(account.id) || account.id==='*0' ||
      account.username!==expected.mikrotik_username || account.profile!==expected.profile ||
      expected.mikrotik_user_id!==null && account.id!==expected.mikrotik_user_id) {
    throw new Error('ROUTER_IDENTITY_MISMATCH');
  }
  return account;
}
function password(row: Context): string {
  return decryptCredential({ ciphertext:row.password_ciphertext,iv:row.password_iv,tag:row.password_tag });
}

// Explicit dependency injection: no default live transport and no route integration.
type ImportedResume = { status: 'ok'; connection: { status: 'ok'; message: string; registrationId: number; deviceId: number; profile: string; startsAt: string | null; endsAt: string } };
type ImportedAccess = { id: number; username: string; router_id: string; profile: string; client_mac: string; ciphertext: string; iv: string; tag: string; starts_at: Date | null; effective_ends_at: Date };

function importedQuery(text: string, values: unknown[]): QueryConfig & Pick<ClientConfig, 'query_timeout'> {
  // pg supports per-query query_timeout; @types/pg declares it only on ClientConfig.
  return { text, values, query_timeout: 5000 };
}

async function resumeImportedAccess(registrationId: number, deviceId: number, router: ActivationRouter, expectedClientMac?: string): Promise<ImportedResume | null> {
  const kind = await pool.query<{ registration_method: string }>(importedQuery('SELECT registration_method FROM public.registrations WHERE id=$1', [registrationId]));
  if (kind.rows[0]?.registration_method !== 'router_import') return null;
  if (typeof expectedClientMac !== 'string' || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(expectedClientMac)) throw new Error('IMPORTED_ACCESS_NOT_AUTHORIZED');
  const client = await pool.connect();
  let locked = false, discard = true, secret = '';
  const allowed = new Set(['IMPORTED_ACCESS_NOT_AUTHORIZED','IMPORTED_ACCESS_BUSY','IMPORTED_ACCESS_REQUIRES_REVIEW','IMPORTED_ACCESS_CHANGED','IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE','ROUTER_IDENTITY_MISMATCH']);
  try {
    locked = (await client.query<{ locked: boolean }>(importedQuery('SELECT pg_try_advisory_lock($1::bigint) AS locked', [registrationId]))).rows[0]?.locked === true;
    if (!locked) throw new Error('IMPORTED_ACCESS_BUSY');
    async function load(): Promise<ImportedAccess> {
      const selected = await client.query<ImportedAccess>(importedQuery(`SELECT h.id,h.mikrotik_username AS username,h.mikrotik_user_id AS router_id,h.profile,d.client_mac,
        h.password_ciphertext AS ciphertext,h.password_iv AS iv,h.password_tag AS tag,h.starts_at,
        LEAST(h.ends_at,COALESCE(r.expires_at,h.ends_at)) AS effective_ends_at
        FROM public.registrations r JOIN public.registration_devices d ON d.registration_id=r.id
        JOIN public.hotspot_logins h ON h.registration_id=r.id AND h.device_id=d.id
        WHERE r.id=$1 AND d.id=$2 AND d.client_mac=$3 AND r.registration_method='router_import'
          AND r.status='verified' AND r.access_revoked_at IS NULL AND d.status='active' AND d.request_type='router_import'
          AND h.login_method='router_import' AND h.active=true AND h.ends_at>clock_timestamp()
          AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
          AND NOT EXISTS(SELECT 1 FROM public.guest_access_operations o WHERE o.registration_id=r.id AND o.status IN ('pending','running','retry_pending','needs_review'))
          AND NOT EXISTS(SELECT 1 FROM public.guest_activation_operations o WHERE o.registration_id=r.id AND o.device_id=d.id
            AND (o.status NOT IN ('succeeded','cancelled') OR o.cancellation_requested_at IS NOT NULL OR o.claim_token IS NOT NULL OR o.lease_until IS NOT NULL))
          AND NOT EXISTS(SELECT 1 FROM public.guest_access_reactivations x WHERE x.registration_id=r.id AND x.status IN ('pending','retry_pending','needs_review'))
          AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log a WHERE a.target_type='registration' AND a.target_id=r.id::text AND a.result='success'
            AND a.action IN ('router_import_confirmed','router_maintenance_confirmed') AND a.metadata_json->>'state' IN ('execution_pending','executing','needs_review'))
        ORDER BY h.id DESC LIMIT 2`, [registrationId,deviceId,expectedClientMac]));
      const row = selected.rows[0];
      if (selected.rows.length !== 1 || !row || row.client_mac !== expectedClientMac ||
          !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.username !== 'string' ||
          !new RegExp('^guest-' + registrationId + '-' + deviceId + '-[a-f0-9]{8}$').test(row.username) ||
          typeof row.router_id !== 'string' || !/^\*[a-fA-F0-9]+$/.test(row.router_id) || /^\*0+$/.test(row.router_id) ||
          typeof row.profile !== 'string' || !row.profile.trim() || row.profile.length > 128 || /[\x00-\x1f\x7f]/.test(row.profile) ||
          !(row.effective_ends_at instanceof Date) || !Number.isFinite(row.effective_ends_at.getTime()) || row.effective_ends_at.getTime() <= Date.now() ||
          row.starts_at !== null && (!(row.starts_at instanceof Date) || !Number.isFinite(row.starts_at.getTime()) || row.starts_at >= row.effective_ends_at)) throw new Error('IMPORTED_ACCESS_REQUIRES_REVIEW');
      if (['ciphertext','iv','tag'].some(key => typeof row[key as 'ciphertext' | 'iv' | 'tag'] !== 'string' || !row[key as 'ciphertext' | 'iv' | 'tag'].length || row[key as 'ciphertext' | 'iv' | 'tag'].length > 4096)) throw new Error('IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE');
      return row;
    }
    const row = await load();
    const signature = (value: ImportedAccess) => JSON.stringify([value.id,value.username,value.router_id,value.profile,value.client_mac,value.ciphertext,value.iv,value.tag,value.starts_at?.toISOString() ?? null,value.effective_ends_at.toISOString()]);
    const pinned = signature(row);
    const accounts = await router.lookup(row.username);
    if (!Array.isArray(accounts) || accounts.length !== 1 || !accounts[0] || accounts[0].id !== row.router_id || accounts[0].username !== row.username || accounts[0].profile !== row.profile) throw new Error('ROUTER_IDENTITY_MISMATCH');
    if (signature(await load()) !== pinned) throw new Error('IMPORTED_ACCESS_CHANGED');
    try { secret = decryptCredential({ ciphertext: row.ciphertext, iv: row.iv, tag: row.tag }); }
    catch { throw new Error('IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE'); }
    if (typeof secret !== 'string' || !secret.length || secret.length > 1024) throw new Error('IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE');
    await router.login({ macAddress: expectedClientMac, username: row.username, password: secret });
    secret = '';
    if (signature(await load()) !== pinned) throw new Error('IMPORTED_ACCESS_CHANGED');
    discard = false;
    return { status: 'ok', connection: { status: 'ok', message: t("msg.existing_imported_wi_fi_access_signed"), registrationId, deviceId, profile: row.profile, startsAt: row.starts_at?.toISOString() ?? null, endsAt: row.effective_ends_at.toISOString() } };
  } catch (error) {
    if (error instanceof Error && allowed.has(error.message)) throw error;
    throw new Error('IMPORTED_ACCESS_RESUME_UNCONFIRMED');
  } finally {
    secret = '';
    if (locked) {
      try { if ((await client.query<{ unlocked: boolean }>(importedQuery('SELECT pg_advisory_unlock($1::bigint) AS unlocked', [registrationId]))).rows[0]?.unlocked !== true) discard = true; }
      catch { discard = true; }
    }
    client.release(discard);
  }
}

export async function activateGuestWithRouter(registrationId: number, deviceId: number, router: ActivationRouter, expectedClientMac?: string) {
  if (![registrationId,deviceId].every(value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647)) throw new Error('INVALID_ACTIVATION_TARGET');
  const imported = await resumeImportedAccess(registrationId,deviceId,router,expectedClientMac);
  if (imported) return imported;
  return orchestrateGuestActivation({
    prepare: async () => { await prepareGuestActivation(registrationId,deviceId); },
    claim: () => claimActivationOperation(registrationId,deviceId),
    authorize: authorizeActivationRouterStep,
    lookupOwnedUser: async claim => {
      const row = await context(claim);
      const accounts = await router.lookup(row.mikrotik_username);
      if (!Array.isArray(accounts) || accounts.length>1) throw new Error('INVALID_ROUTER_STATE');
      if (!accounts.length) {
        if (row.mikrotik_user_id!==null || row.router_create_state!=='not_started') throw new Error('ROUTER_IDENTITY_MISMATCH');
        return null;
      }
      // A known immutable router ID is required to adopt an existing account.
      // Name/profile alone are insufficient proof of ownership.
      if (row.mikrotik_user_id===null) throw new Error('ROUTER_OWNERSHIP_UNCONFIRMED');
      return validate(accounts[0]!,row);
    },
    createUser: async claim => {
      const row = await context(claim);
      if (row.router_create_state!=='outcome_unknown' || row.mikrotik_user_id!==null) throw new Error('UNSAFE_ACTIVATION_STEP');
      return validate(await router.create({ username:row.mikrotik_username,password:password(row),
        profile:row.profile,limitUptime:`${row.remaining_seconds}s`,
        comment:`guest-activation:${claim.operationId}:${registrationId}:${deviceId} | gp-expiry-v1=${row.effective_ends_at.toISOString()}` }),row);
    },
    recordUser: recordActivationRouterUser,
    persist: persistActivationAccess,
    login: async claim => {
      const row = await context(claim);
      if (row.router_create_state!=='confirmed' || !row.mikrotik_user_id) throw new Error('UNSAFE_ACTIVATION_STEP');
      await router.login({ macAddress:row.client_mac,username:row.mikrotik_username,password:password(row) });
    },
    finish: finishActivationOperation,
    defer: deferActivationOperation
  });
}
