import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { compareRouterState } from './admin-prod-src-router-reconciliation.js';
import type { RouterSnapshot } from './admin-prod-src-guest-revocation.js';
import type { MaintenanceDatabaseState, MaintenanceDevice } from './admin-prod-src-router-maintenance-plan.js';

type Client = Pick<PoolClient, 'query'>;
function fail(code: string): never { throw new Error(code); }
function validId(value: number): boolean { return Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
async function query(client: Client, text: string, values: unknown[] = []) {
  return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
}

// Internal read adapter. Caller supplies one transaction; confirmation and execution must
// additionally hold the registration lock. These reads are not execution authorization.
// No plaintext or encrypted passwords leave this adapter.
export async function loadMaintenanceDatabaseState(client: Client, registrationId: number): Promise<MaintenanceDatabaseState> {
  if (!validId(registrationId)) fail('MAINTENANCE_REGISTRATION_INVALID');
  const registration = await query(client, `SELECT id,status,access_revoked_at IS NOT NULL AS revoked,
    floor(extract(epoch FROM COALESCE(expires_at,verified_at+make_interval(hours=>access_duration_hours)))*1000)::double precision AS expires_ms,
    updated_at::text AS registration_version,access_revocation_operation_id::text AS revocation_id
    FROM public.registrations WHERE id=$1`, [registrationId]);
  if (registration.rows.length !== 1) fail('MAINTENANCE_REGISTRATION_NOT_FOUND');
  const owner = registration.rows[0];
  const selected = await query(client, `SELECT d.id,d.status AS device_status,d.updated_at::text AS device_version,
    md5(COALESCE(d.client_mac,'')) AS device_identity_version,
    h.id AS login_id,h.mikrotik_username AS username,h.mikrotik_user_id AS router_id,h.profile,
    COALESCE(h.active,false) AS login_active,COALESCE(h.login_count,0)::int AS login_count,
    floor(extract(epoch FROM h.ends_at)*1000)::double precision AS login_ends_ms,
    (h.password_ciphertext IS NOT NULL AND h.password_iv IS NOT NULL AND h.password_tag IS NOT NULL) AS credentials_available,
    md5(jsonb_build_array(h.password_ciphertext,h.password_iv,h.password_tag)::text) AS credential_version
    FROM public.registration_devices d
    LEFT JOIN LATERAL (
      SELECT login.*,count(*) OVER () AS login_count FROM public.hotspot_logins login
      WHERE login.registration_id=$1 AND login.device_id=d.id
      ORDER BY login.active DESC,login.created_at DESC,login.id DESC LIMIT 1
    ) h ON true WHERE d.registration_id=$1 ORDER BY d.id LIMIT 1001`, [registrationId]);
  if (selected.rows.length > 1000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const operations = await query(client, `SELECT 'activation' AS kind,id::text,status,updated_at::text AS version,
      (claim_token IS NOT NULL OR lease_until IS NOT NULL) AS has_claim,router_create_state,
      (status='retry_pending' AND router_create_state='confirmed' AND last_error_code='ACTIVATION_LOOKUP_FAILED'
        AND cancellation_requested_at IS NULL AND claim_token IS NULL AND lease_until IS NULL
        AND EXISTS (SELECT 1 FROM public.hotspot_logins h
          WHERE h.registration_id=guest_activation_operations.registration_id
            AND h.device_id=guest_activation_operations.device_id
            AND h.mikrotik_username=guest_activation_operations.mikrotik_username
            AND h.mikrotik_user_id=guest_activation_operations.mikrotik_user_id
            AND h.profile=guest_activation_operations.profile AND h.active=true
            AND h.ends_at>clock_timestamp())) AS recoverable_resume
    FROM public.guest_activation_operations WHERE registration_id=$1
    UNION ALL SELECT 'revocation',id::text,status,updated_at::text,
      (claim_token IS NOT NULL OR lease_until IS NOT NULL),NULL::text,false
      FROM public.guest_access_operations WHERE registration_id=$1
    UNION ALL SELECT 'reactivation',id::text,status,updated_at::text,false,NULL::text,false
      FROM public.guest_access_reactivations WHERE registration_id=$1
    UNION ALL SELECT 'extension',id::text,status,updated_at::text,false,NULL::text,false
      FROM public.guest_access_extensions WHERE registration_id=$1
    ORDER BY kind,id LIMIT 10001`, [registrationId]);
  if (operations.rows.length > 10000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const references = await query(client, `SELECT 'login' AS kind,id::text AS source_id,device_id,mikrotik_username,mikrotik_user_id
    FROM public.hotspot_logins WHERE registration_id=$1
    UNION ALL SELECT 'activation',id::text,device_id,mikrotik_username,mikrotik_user_id
      FROM public.guest_activation_operations WHERE registration_id=$1
    UNION ALL SELECT 'revocation',o.id::text,t.device_id,t.mikrotik_username,t.mikrotik_user_id
      FROM public.guest_access_operation_targets t JOIN public.guest_access_operations o ON o.id=t.operation_id WHERE o.registration_id=$1
    UNION ALL SELECT 'reactivation',a.id::text,t.device_id,t.mikrotik_username,t.mikrotik_user_id
      FROM public.guest_access_reactivation_targets t JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id WHERE a.registration_id=$1
    ORDER BY kind,source_id,device_id,mikrotik_username LIMIT 10001`, [registrationId]);
  if (references.rows.length > 10000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const devices: MaintenanceDevice[] = selected.rows.map(row => ({ id: Number(row.id), username: row.username ?? null,
    routerId: row.router_id ?? null, profile: row.profile ?? null,
    expectedPresent: row.login_active === true && owner.status === 'verified' && owner.revoked === false,
    credentialsAvailable: row.credentials_available === true }));
  if (devices.some(device => !validId(device.id))) fail('MAINTENANCE_DATABASE_INVALID');
  const ids = devices.map(device => device.id);
  const names = [...new Set(references.rows.map(row => row.mikrotik_username).filter(value => typeof value === 'string'))];
  const blockers = new Set<string>();
  // A failed read-only resume of persisted access must not deadlock explicit maintenance.
  for (const operation of operations.rows) if (operation.has_claim === true || (!['succeeded','cancelled'].includes(operation.status) && operation.recoverable_resume !== true) ||
      operation.kind === 'activation' && operation.status === 'succeeded' && operation.router_create_state !== 'confirmed') blockers.add('operation:' + operation.kind + ':' + operation.id);
  if (selected.rows.some(row => Number(row.login_count) > 1)) blockers.add('multiple_device_logins');
  if (references.rows.some(row => !ids.includes(Number(row.device_id)))) blockers.add('reference_device_missing');
  if (devices.some(device => device.username === null && references.rows.some(row => Number(row.device_id) === device.id))) blockers.add('reference_without_login');
  const queued = await query(client, `SELECT id::text,metadata_json->>'state' AS state FROM public.admin_audit_log
    WHERE target_type='registration' AND target_id=$1::text AND action='router_maintenance_confirmed'
      AND metadata_json->>'state' IN ('execution_pending','executing','needs_review') ORDER BY id LIMIT 101`, [registrationId]);
  if (queued.rows.length > 100) fail('MAINTENANCE_TARGET_TOO_LARGE');
  for (const job of queued.rows) blockers.add('maintenance:' + job.id);
  const cross = await query(client, `SELECT 1 FROM public.hotspot_logins WHERE registration_id<>$1
      AND (device_id=ANY($2::int[]) OR mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_activation_operations WHERE registration_id<>$1
      AND (device_id=ANY($2::int[]) OR mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_access_operation_targets t JOIN public.guest_access_operations o ON o.id=t.operation_id
      WHERE o.registration_id<>$1 AND (t.device_id=ANY($2::int[]) OR t.mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_access_reactivation_targets t JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
      WHERE a.registration_id<>$1 AND (t.device_id=ANY($2::int[]) OR t.mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.email_otps WHERE device_id=ANY($2::int[]) AND registration_id<>$1
    UNION ALL SELECT 1 FROM public.sms_otp_challenges WHERE (device_id=ANY($2::int[]) AND registration_id<>$1)
      OR (registration_id=$1 AND NOT(device_id=ANY($2::int[])))
    UNION ALL SELECT 1 FROM public.qr_access_tokens WHERE consumed_device_id=ANY($2::int[]) AND consumed_registration_id IS DISTINCT FROM $1
    UNION ALL SELECT 1 FROM public.qr_pairing_sessions WHERE claimed_device_id=ANY($2::int[]) AND claimed_registration_id IS DISTINCT FROM $1
    LIMIT 1`, [registrationId, ids, names]);
  if (cross.rows.length) blockers.add('cross_registration_reference');
  const version = createHash('sha256').update(JSON.stringify([owner,selected.rows,operations.rows,references.rows,queued.rows, [...blockers].sort()])).digest('hex');
  return { registrationId, version, status: owner.status, revoked: owner.revoked,
    expiresAt: owner.expires_ms === null ? null : Number(owner.expires_ms), blockers: [...blockers].sort(), devices };
}

// Uses the latest queue result, never an arbitrary browser-supplied report.
// Reconstructs only the bounded router fields needed by the planner.
export async function loadMaintenanceRouterEvidence(client: Client, now = Date.now()): Promise<{ snapshot: RouterSnapshot; checkedAt: number }> {
  if (!Number.isSafeInteger(now) || now < 0) fail('MAINTENANCE_EVIDENCE_INVALID');
  const jobs = await query(client, `SELECT status,result_json FROM public.router_reconciliation_jobs
    ORDER BY (status IN ('pending','running')) DESC,requested_at DESC,id DESC LIMIT 1`);
  const job = jobs.rows[0], value = job?.result_json;
  // A completed inventory may report operations on unrelated registrations.
  // The planner separately validates blockers and identity for the selected registration.
  if (job?.status !== 'succeeded' || !value || value.checking !== false || !['aligned','differences','in_progress','needs_review'].includes(value.state) ||
      !Number.isSafeInteger(value.checkedAt) || value.checkedAt < 0 || value.checkedAt > now || now-value.checkedAt >= 120000 ||
      !value.report || !Array.isArray(value.report.rows) || !Array.isArray(value.report.orphans) ||
      value.report.rows.length > 10000 || value.report.orphans.length > 10000) fail('MAINTENANCE_EVIDENCE_INVALID');
  const snapshot: RouterSnapshot = { users: [], sessions: [], cookies: [] };
  for (const kind of ['users','sessions','cookies'] as const) {
    const entries = new Map<string, { id: string; username: string }>();
    for (const row of [...value.report.rows,...value.report.orphans]) {
      if (!row || !Array.isArray(row[kind]) || row[kind].length > 10000) fail('MAINTENANCE_EVIDENCE_INVALID');
      for (const entry of row[kind]) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.username !== 'string') fail('MAINTENANCE_EVIDENCE_INVALID');
        const previous = entries.get(entry.id);
        if (previous && previous.username !== entry.username) fail('MAINTENANCE_EVIDENCE_INVALID');
        entries.set(entry.id, { id: entry.id, username: entry.username });
        if (entries.size > 10000) fail('MAINTENANCE_TARGET_TOO_LARGE');
      }
    }
    snapshot[kind] = [...entries.values()];
  }
  try { compareRouterState([],snapshot); } catch { fail('MAINTENANCE_EVIDENCE_INVALID'); }
  return { snapshot, checkedAt: value.checkedAt };
}
