import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { compareRouterState } from './prod-src-lib-router-reconciliation.js';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import type { MaintenanceWorkerContext, MaintenanceWorkerEffect } from './prod-src-lib-router-maintenance-worker.js';

export type MaintenanceWorkerDevice = Readonly<{
  id: number; username: string | null; routerId: string | null; profile: string | null;
  expectedPresent: boolean; credentialsAvailable: boolean; storedEndsAt: number | null;
}>;
export type MaintenanceWorkerDatabaseState = Readonly<{
  registrationId: number; version: string; status: string; revoked: boolean; expiresAt: number | null;
  blockers: readonly string[]; devices: readonly MaintenanceWorkerDevice[];
}>;
function fail(code: string): never { throw new Error(code); }
function validId(value: number): boolean { return Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
async function query(client: PoolClient, text: string, values: unknown[] = []) {
  return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
}
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const effectState = (effects: readonly MaintenanceWorkerEffect[]) => effects.map(effect => [
  effect.deviceId,effect.username,effect.previousRouterId,effect.routerId,effect.profile,effect.endsAt,effect.effect
]);

// Caller owns one transaction. Call context.assertClaim before acquiring its connection
// and again after releasing it; do not hold a connection while reading the router.
// This function acquires the registration lock and pins the matching executing approval.
// It is internal worker code, not an alternative HTTP authorization mechanism.
export async function loadMaintenanceWorkerDatabaseState(client: PoolClient, context: MaintenanceWorkerContext): Promise<MaintenanceWorkerDatabaseState> {
  context.signal.throwIfAborted();
  const registrationId = context.plan.registrationId;
  if (!validId(registrationId) || context.actor !== context.plan.actor || typeof context.approvalId !== 'string' ||
      context.approvalId.trim() !== context.approvalId || !/^[1-9][0-9]{0,18}$/.test(context.approvalId) ||
      BigInt(context.approvalId) > 9223372036854775807n || Date.now() >= context.plan.expiresAt) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
  const lock = await query(client,'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',[registrationId]);
  if (lock.rows[0]?.locked !== true) fail('MAINTENANCE_OPERATION_IN_PROGRESS');
  const parent = await query(client,'SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE',[registrationId]);
  if (parent.rows.length !== 1) fail('MAINTENANCE_REGISTRATION_NOT_FOUND');
  const approval = await query(client,`SELECT id FROM public.admin_audit_log WHERE id=$1::bigint
    AND actor_type='authentik_user' AND actor_id=$2 AND result='success' AND action='router_maintenance_confirmed'
    AND target_type='registration' AND target_id=$3::text AND metadata_json->>'schemaVersion'='1'
    AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$4::jsonb
    AND metadata_json->>'claimFingerprint' ~ '^[a-f0-9]{64}$'
    AND CASE WHEN jsonb_typeof(metadata_json->'leaseUntil')='number' THEN (metadata_json->>'leaseUntil')::numeric ELSE 0 END>extract(epoch FROM clock_timestamp())*1000
    FOR SHARE`,[context.approvalId,context.actor,registrationId,JSON.stringify(context.plan)]);
  if (approval.rows.length !== 1) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
  const registration = await query(client,`SELECT id,status,access_revoked_at IS NOT NULL AS revoked,
    floor(extract(epoch FROM COALESCE(expires_at,verified_at+make_interval(hours=>access_duration_hours)))*1000)::double precision AS expires_ms,
    updated_at::text AS registration_version,access_revocation_operation_id::text AS revocation_id
    FROM public.registrations WHERE id=$1`,[registrationId]);
  if (registration.rows.length !== 1) fail('MAINTENANCE_REGISTRATION_NOT_FOUND');
  const owner = registration.rows[0];
  const selected = await query(client,`SELECT d.id,d.status AS device_status,d.updated_at::text AS device_version,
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
    ) h ON true WHERE d.registration_id=$1 ORDER BY d.id LIMIT 1001`,[registrationId]);
  if (selected.rows.length > 1000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const operations = await query(client,`SELECT 'activation' AS kind,id::text,status,updated_at::text AS version,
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
      (claim_token IS NOT NULL OR lease_until IS NOT NULL),NULL::text,false FROM public.guest_access_operations WHERE registration_id=$1
    UNION ALL SELECT 'reactivation',id::text,status,updated_at::text,false,NULL::text,false FROM public.guest_access_reactivations WHERE registration_id=$1
    UNION ALL SELECT 'extension',id::text,status,updated_at::text,false,NULL::text,false FROM public.guest_access_extensions WHERE registration_id=$1
    ORDER BY kind,id LIMIT 10001`,[registrationId]);
  if (operations.rows.length > 10000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const references = await query(client,`SELECT 'login' AS kind,id::text AS source_id,device_id,mikrotik_username,mikrotik_user_id
    FROM public.hotspot_logins WHERE registration_id=$1
    UNION ALL SELECT 'activation',id::text,device_id,mikrotik_username,mikrotik_user_id FROM public.guest_activation_operations WHERE registration_id=$1
    UNION ALL SELECT 'revocation',o.id::text,t.device_id,t.mikrotik_username,t.mikrotik_user_id
      FROM public.guest_access_operation_targets t JOIN public.guest_access_operations o ON o.id=t.operation_id WHERE o.registration_id=$1
    UNION ALL SELECT 'reactivation',a.id::text,t.device_id,t.mikrotik_username,t.mikrotik_user_id
      FROM public.guest_access_reactivation_targets t JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id WHERE a.registration_id=$1
    ORDER BY kind,source_id,device_id,mikrotik_username LIMIT 10001`,[registrationId]);
  if (references.rows.length > 10000) fail('MAINTENANCE_TARGET_TOO_LARGE');
  const devices: MaintenanceWorkerDevice[] = selected.rows.map(row => ({ id: Number(row.id),username: row.username ?? null,
    routerId: row.router_id ?? null,profile: row.profile ?? null,
    expectedPresent: row.login_active === true && owner.status === 'verified' && owner.revoked === false,
    credentialsAvailable: row.credentials_available === true,storedEndsAt: row.login_ends_ms === null ? null : Number(row.login_ends_ms) }));
  if (devices.some(device => !validId(device.id))) fail('MAINTENANCE_DATABASE_INVALID');
  const ids = devices.map(device => device.id);
  const names = [...new Set(references.rows.map(row => row.mikrotik_username).filter(value => typeof value === 'string'))];
  const blockers = new Set<string>();
  // Keep exactly the same recovery eligibility as the admin planner.
  for (const operation of operations.rows) if (operation.has_claim === true || (!['succeeded','cancelled'].includes(operation.status) && operation.recoverable_resume !== true) ||
      operation.kind === 'activation' && operation.status === 'succeeded' && operation.router_create_state !== 'confirmed') blockers.add('operation:' + operation.kind + ':' + operation.id);
  if (selected.rows.some(row => Number(row.login_count) > 1)) blockers.add('multiple_device_logins');
  if (references.rows.some(row => !ids.includes(Number(row.device_id)))) blockers.add('reference_device_missing');
  if (devices.some(device => device.username === null && references.rows.some(row => Number(row.device_id) === device.id))) blockers.add('reference_without_login');
  const queued = await query(client,`SELECT id::text,metadata_json->>'state' AS state FROM public.admin_audit_log
    WHERE target_type='registration' AND target_id=$1::text AND action='router_maintenance_confirmed'
      AND metadata_json->>'state' IN ('execution_pending','executing','needs_review') AND id<>$2::bigint ORDER BY id LIMIT 101`,[registrationId,context.approvalId]);
  if (queued.rows.length > 100) fail('MAINTENANCE_TARGET_TOO_LARGE');
  for (const job of queued.rows) blockers.add('maintenance:' + job.id);
  const cross = await query(client,`SELECT 1 FROM public.hotspot_logins WHERE registration_id<>$1 AND (device_id=ANY($2::int[]) OR mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_activation_operations WHERE registration_id<>$1 AND (device_id=ANY($2::int[]) OR mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_access_operation_targets t JOIN public.guest_access_operations o ON o.id=t.operation_id
      WHERE o.registration_id<>$1 AND (t.device_id=ANY($2::int[]) OR t.mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.guest_access_reactivation_targets t JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
      WHERE a.registration_id<>$1 AND (t.device_id=ANY($2::int[]) OR t.mikrotik_username=ANY($3::text[]))
    UNION ALL SELECT 1 FROM public.email_otps WHERE device_id=ANY($2::int[]) AND registration_id<>$1
    UNION ALL SELECT 1 FROM public.sms_otp_challenges WHERE (device_id=ANY($2::int[]) AND registration_id<>$1) OR (registration_id=$1 AND NOT(device_id=ANY($2::int[])))
    UNION ALL SELECT 1 FROM public.qr_access_tokens WHERE consumed_device_id=ANY($2::int[]) AND consumed_registration_id IS DISTINCT FROM $1
    UNION ALL SELECT 1 FROM public.qr_pairing_sessions WHERE claimed_device_id=ANY($2::int[]) AND claimed_registration_id IS DISTINCT FROM $1 LIMIT 1`,[registrationId,ids,names]);
  if (cross.rows.length) blockers.add('cross_registration_reference');
  const version = hash([owner,selected.rows,operations.rows,references.rows,queued.rows,[...blockers].sort()]);
  context.signal.throwIfAborted();
  return { registrationId,version,status: owner.status,revoked: owner.revoked,
    expiresAt: owner.expires_ms === null ? null : Number(owner.expires_ms),blockers: [...blockers].sort(),devices };
}

// Whole-plan preflight before the first side effect, not a validator of partially changed state.
// Evidence must come from a fresh bounded router read outside the database transaction.
export function assertMaintenanceWorkerState(context: MaintenanceWorkerContext, db: MaintenanceWorkerDatabaseState,
  evidence: { snapshot: RouterSnapshot; checkedAt: number }): void {
  context.signal.throwIfAborted();
  const plan = context.plan, now = Date.now();
  if (plan.actor !== context.actor || plan.registrationId !== db.registrationId || plan.expiresAt <= now || db.blockers.length ||
      db.version !== plan.databaseVersion || !Number.isSafeInteger(evidence.checkedAt) || evidence.checkedAt > now || now-evidence.checkedAt > 30000) fail('MAINTENANCE_PLAN_CHANGED');
  const devices = [...db.devices].sort((a,b) => a.id-b.id);
  if (JSON.stringify(devices.map(device => device.id)) !== JSON.stringify(plan.deviceIds)) fail('MAINTENANCE_PLAN_CHANGED');
  if (plan.action !== 'delete_database' && (db.revoked || db.status !== 'verified' || db.expiresAt === null || db.expiresAt <= now)) fail('MAINTENANCE_ACCESS_NOT_ACTIVE');
  const report = compareRouterState(devices.filter(device => device.username !== null).map(device => ({ registrationId: db.registrationId,
    deviceId: device.id,username: device.username!,userId: device.routerId,expectedPresence: device.expectedPresent ? 'present' as const : 'absent' as const })),evidence.snapshot);
  const hard = new Set(['invalid_database_reference','conflicting_database_reference','duplicate_router_username','protected_router_user']);
  if (report.rows.some(row => row.issues.some(issue => hard.has(issue)))) fail('MAINTENANCE_IDENTITY_CONFLICT');
  const routerState: RouterSnapshot = { users: [],sessions: [],cookies: [] };
  for (const kind of ['users','sessions','cookies'] as const) routerState[kind] = evidence.snapshot[kind]
    .filter(entry => /^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(entry.username) && entry.username.split('-')[1] === String(db.registrationId))
    .map(entry => ({ id: entry.id,username: entry.username })).sort((a,b) => a.id.localeCompare(b.id) || a.username.localeCompare(b.username));
  const stateDigest = hash([db.registrationId,db.version,db.status,db.revoked,db.expiresAt,
    devices.map(device => [device.id,device.username,device.routerId,device.expectedPresent,device.profile,device.credentialsAvailable]),routerState]);
  if (stateDigest !== plan.stateDigest) fail('MAINTENANCE_PLAN_CHANGED');
  const effects: MaintenanceWorkerEffect[] = [];
  if (plan.action !== 'delete_database') for (const device of devices) {
    if (!device.expectedPresent || device.username === null) continue;
    const row = report.rows.find(value => value.reference.deviceId === device.id && value.reference.username === device.username);
    if (!row) fail('MAINTENANCE_IDENTITY_CONFLICT');
    if (plan.action === 'adopt_router') {
      if (row.users.length !== 1) fail('MAINTENANCE_ROUTER_ACCOUNT_NOT_UNIQUE');
      if (device.routerId !== row.users[0].id) effects.push({ deviceId: device.id,username: device.username,previousRouterId: device.routerId,
        routerId: row.users[0].id,profile: null,endsAt: null,effect: 'update_database_reference' });
    } else {
      if (row.users.length) continue;
      if (row.sessions.length || row.cookies.length) fail('MAINTENANCE_DYNAMIC_STATE_REQUIRES_REVIEW');
      if (!device.credentialsAvailable || device.profile === null) fail('MAINTENANCE_CREDENTIALS_UNAVAILABLE');
      if (device.storedEndsAt === null || !Number.isSafeInteger(device.storedEndsAt) || db.expiresAt! > device.storedEndsAt) fail('MAINTENANCE_PLAN_CHANGED');
      effects.push({ deviceId: device.id,username: device.username,previousRouterId: device.routerId,
        routerId: null,profile: device.profile,endsAt: db.expiresAt,effect: 'create_router_account' });
    }
  }
  if (JSON.stringify(effectState(effects)) !== JSON.stringify(effectState(plan.effects))) fail('MAINTENANCE_PLAN_CHANGED');
  context.signal.throwIfAborted();
}
