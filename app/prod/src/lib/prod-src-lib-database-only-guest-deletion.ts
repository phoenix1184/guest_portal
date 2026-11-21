import type { Pool, PoolClient } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import type { MaintenanceWorkerContext, MaintenanceWorkerReceipt } from './prod-src-lib-router-maintenance-worker.js';
import { loadMaintenanceWorkerDatabaseState, assertMaintenanceWorkerState } from './prod-src-lib-router-maintenance-state.js';

function fail(code: string): never { throw new Error(code); }
function validId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }

// Separate explicit database-only scope. Never calls or weakens deleteGuestData's
// router-absence proof. Only a read-only snapshot capability is accepted.
// The planner must emit the full warning below before this action can execute.
export function createDatabaseOnlyGuestDeletion(options: {
  pool: Pick<Pool,'connect'>; snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
}) {
  if (typeof options.snapshot !== 'function' || typeof options.pool.connect !== 'function') fail('MAINTENANCE_DATABASE_DELETION_CONFIGURATION_INVALID');
  async function query(client: PoolClient, text: string, values: unknown[] = []) {
    return client.query({ text,values,query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function acquire(signal: AbortSignal): Promise<PoolClient> {
    signal.throwIfAborted(); let expired = false, timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
    const connection = options.pool.connect().then(client => { if (expired) { client.release(true); fail('MAINTENANCE_DATABASE_DELETION_ACQUIRE_TIMEOUT'); } return client; });
    const deadline = new Promise<PoolClient>((_resolve,reject) => {
      abort = () => { expired = true; reject(new Error('MAINTENANCE_DATABASE_DELETION_ABORTED')); };
      timer = setTimeout(() => { expired = true; reject(new Error('MAINTENANCE_DATABASE_DELETION_ACQUIRE_TIMEOUT')); },5000);
      signal.addEventListener('abort',abort,{ once: true }); if (signal.aborted) abort();
    });
    try { return await Promise.race([connection,deadline]); }
    catch (error) { expired = true; throw error; }
    finally { if (timer !== undefined) clearTimeout(timer); if (abort) signal.removeEventListener('abort',abort); }
  }
  async function pinned(client: PoolClient, context: MaintenanceWorkerContext): Promise<void> {
    context.signal.throwIfAborted();
    const result = await query(client,`SELECT id FROM public.admin_audit_log WHERE id=$1::bigint AND actor_type='authentik_user'
      AND actor_id=$2 AND action='router_maintenance_confirmed' AND result='success' AND target_type='registration' AND target_id=$3::text
      AND metadata_json->>'schemaVersion'='1' AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$4::jsonb
      AND metadata_json->'plan'->>'action'='delete_database' AND metadata_json->'plan'->'effects'='[]'::jsonb
      AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
      AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000`,
      [context.approvalId,context.actor,context.plan.registrationId,JSON.stringify(context.plan)]);
    if (result.rows.length !== 1) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
  }
  return Object.freeze({
    async execute(context: MaintenanceWorkerContext): Promise<MaintenanceWorkerReceipt> {
      const plan = context.plan;
      const confirmation = 'Registrierung #' + plan.registrationId + ' mit ' + plan.deviceIds.length +
        ' Gerät(en) nur aus der Datenbank löschen? Routerzugänge bleiben bestehen. Die automatische Ablaufbereinigung über diese Registrierung entfällt.';
      if (plan.action !== 'delete_database' || plan.effects.length !== 0 || plan.confirmationText !== confirmation ||
          !validId(plan.registrationId)) fail('MAINTENANCE_DATABASE_DELETION_CONFIRMATION_INVALID');
      await context.assertClaim(); context.signal.throwIfAborted();
      const snapshot = await options.snapshot(context.signal);
      const evidence = { snapshot,checkedAt: Date.now() };
      context.signal.throwIfAborted();
      const client = await acquire(context.signal); let begun = false, discard = false;
      let affected: number[] = [];
      try {
        await query(client,'BEGIN'); begun = true;
        await query(client,"SET LOCAL lock_timeout='3s'"); await query(client,"SET LOCAL statement_timeout='12s'");
        await query(client,"SET LOCAL idle_in_transaction_session_timeout='15s'");
        const database = await query(client,'SELECT current_database() AS name');
        if (!['guest_portal','guest_portal_test'].includes(database.rows[0]?.name)) fail('MAINTENANCE_DATABASE_INVALID');
        const state = await loadMaintenanceWorkerDatabaseState(client,context);
        assertMaintenanceWorkerState(context,state,evidence);
        await pinned(client,context);
        affected = state.devices.map(device => device.id).sort((a,b) => a-b);
        const deviceSet = new Set(affected);
        const extraLinks = await query(client,`SELECT 1 FROM public.email_otps
          WHERE (device_id=ANY($2::int[]) AND registration_id<>$1)
            OR (registration_id=$1 AND device_id IS NOT NULL AND NOT(device_id=ANY($2::int[])))
          UNION ALL SELECT 1 FROM public.guest_access_extension_targets t JOIN public.guest_access_extensions e ON e.id=t.extension_id
            WHERE (t.device_id=ANY($2::int[]) AND e.registration_id<>$1)
              OR (e.registration_id=$1 AND NOT(t.device_id=ANY($2::int[]))) LIMIT 1`,[plan.registrationId,affected]);
        if (extraLinks.rows.length) fail('MAINTENANCE_CROSS_REGISTRATION_REFERENCE');
        const tokens = await query(client,`SELECT id,consumed_registration_id,consumed_device_id FROM public.qr_access_tokens
          WHERE consumed_registration_id=$1 OR consumed_device_id=ANY($2::int[]) ORDER BY id LIMIT 10001 FOR UPDATE`,[plan.registrationId,affected]);
        if (tokens.rows.length > 10000 || tokens.rows.some(row => !validId(row.id) || row.consumed_registration_id !== plan.registrationId ||
            row.consumed_device_id !== null && !deviceSet.has(Number(row.consumed_device_id)))) fail('MAINTENANCE_CROSS_REGISTRATION_REFERENCE');
        const tokenIds = tokens.rows.map(row => Number(row.id));
        const sessions = await query(client,`SELECT id,claimed_registration_id,claimed_device_id FROM public.qr_pairing_sessions
          WHERE claimed_registration_id=$1 OR claimed_device_id=ANY($2::int[]) OR qr_access_token_id=ANY($3::int[])
          ORDER BY id LIMIT 10001 FOR UPDATE`,[plan.registrationId,affected,tokenIds]);
        if (sessions.rows.length > 10000 || sessions.rows.some(row => !validId(row.id) ||
            row.claimed_registration_id !== null && row.claimed_registration_id !== plan.registrationId ||
            row.claimed_device_id !== null && !deviceSet.has(Number(row.claimed_device_id)))) fail('MAINTENANCE_CROSS_REGISTRATION_REFERENCE');
        const sessionIds = sessions.rows.map(row => Number(row.id));
        // Fence report writers while removing guest information from persisted snapshots.
        // Pending observational jobs remain pending and can run against the post-delete state.
        await query(client,'LOCK TABLE public.router_reconciliation_jobs IN SHARE ROW EXCLUSIVE MODE');
        await pinned(client,context);
        const interrupted = await query(client,`WITH stamp AS (SELECT clock_timestamp() AS at)
          UPDATE public.router_reconciliation_jobs SET status='failed',error_code='DATABASE_CHANGED_DURING_CHECK',
            completed_at=stamp.at,claim_token=NULL,lease_until=NULL,result_json=NULL,transport_warning=NULL
          FROM stamp WHERE status='running' RETURNING id`);
        await query(client,`WITH stamp AS (SELECT clock_timestamp() AS at)
          UPDATE public.router_reconciliation_jobs j SET result_json=CASE WHEN
            EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.result_json->'observations')='array' THEN j.result_json->'observations' ELSE '[]'::jsonb END) item
              WHERE item->'reference'->>'registrationId'=$1::text)
            OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.result_json->'report'->'rows')='array' THEN j.result_json->'report'->'rows' ELSE '[]'::jsonb END) item
              WHERE item->'reference'->>'registrationId'=$1::text)
            OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.result_json->'report'->'orphans')='array' THEN j.result_json->'report'->'orphans' ELSE '[]'::jsonb END) item
              WHERE item->>'username' LIKE ('guest-'||$1::text||'-%'))
          THEN jsonb_build_object('state',j.result_json->>'state','checkedAt',0,'checking',false,
            'report',jsonb_build_object('state',j.result_json->>'state','rows','[]'::jsonb,'orphans','[]'::jsonb),
            'observations','[]'::jsonb,'redactedAt',stamp.at,'redactionReason','guest_database_deletion')
          ELSE j.result_json||jsonb_build_object('checkedAt',0,'invalidatedAt',stamp.at,
            'previousCheckedAt',COALESCE(j.result_json->'previousCheckedAt',j.result_json->'checkedAt')) END
          FROM stamp WHERE j.status='succeeded'`,[plan.registrationId]);
        const pairingRemoved = await query(client,`DELETE FROM public.qr_pairing_sessions WHERE claimed_registration_id=$1
          OR claimed_device_id=ANY($2::int[]) OR qr_access_token_id=ANY($3::int[]) RETURNING id`,[plan.registrationId,affected,tokenIds]);
        if (pairingRemoved.rows.length !== sessionIds.length) fail('MAINTENANCE_PLAN_CHANGED');
        const revokedTokens = await query(client,`UPDATE public.qr_access_tokens SET status='revoked',consumed_at=NULL,failed_at=NULL,
          consumed_registration_id=NULL,consumed_device_id=NULL,host_guest_name=NULL,updated_at=clock_timestamp()
          WHERE id=ANY($1::int[]) RETURNING id`,[tokenIds]);
        if (revokedTokens.rows.length !== tokenIds.length) fail('MAINTENANCE_PLAN_CHANGED');
        await query(client,'DELETE FROM public.email_otps WHERE registration_id=$1',[plan.registrationId]);
        await query(client,'DELETE FROM public.sms_otp_challenges WHERE registration_id=$1',[plan.registrationId]);
        await query(client,'DELETE FROM public.hotspot_logins WHERE registration_id=$1',[plan.registrationId]);
        await query(client,'DELETE FROM public.guest_activation_operations WHERE registration_id=$1',[plan.registrationId]);
        const removedDevices = await query(client,'DELETE FROM public.registration_devices WHERE registration_id=$1 RETURNING id',[plan.registrationId]);
        if (removedDevices.rows.length !== affected.length) fail('MAINTENANCE_PLAN_CHANGED');
        await query(client,'UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1',[plan.registrationId]);
        await query(client,`DELETE FROM public.guest_access_operation_targets WHERE operation_id IN
          (SELECT id FROM public.guest_access_operations WHERE registration_id=$1)`,[plan.registrationId]);
        // Closed reactivations and their targets cascade from their revocation operation.
        await query(client,'DELETE FROM public.guest_access_operations WHERE registration_id=$1',[plan.registrationId]);
        // Closed extensions and their targets cascade from the registration.
        const removed = await query(client,'DELETE FROM public.registrations WHERE id=$1 RETURNING id',[plan.registrationId]);
        if (removed.rows.length !== 1) fail('MAINTENANCE_REGISTRATION_NOT_REMOVED');
        await query(client,`UPDATE public.admin_audit_log SET metadata_json=CASE
          WHEN actor_type='authentik_user' AND actor_id=$6::text AND result='success'
            AND action='router_maintenance_batch_preview' AND target_type='registration'
            AND metadata_json->>'schemaVersion'='1' AND metadata_json->>'action'='delete_database'
            AND metadata_json->'childIds' @> jsonb_build_array($4::text)
          THEN jsonb_build_object('schemaVersion',1,'requestId',metadata_json->'requestId',
            'action',metadata_json->'action','registrationIds',metadata_json->'registrationIds',
            'childIds',metadata_json->'childIds')
          ELSE '{}'::jsonb END
          WHERE id<>$4::bigint AND (
          (target_type='registration' AND target_id=$1::text)
          OR (target_type IN ('qr_access_token','qr_token','qrtoken') AND target_id=ANY($2::text[]))
          OR (target_type IN ('qr_pairing_session','qrpairingsession') AND target_id=ANY($3::text[]))
          OR (target_type='registration_device' AND target_id=ANY($5::text[])))`,
          [plan.registrationId,tokenIds.map(String),sessionIds.map(String),context.approvalId,affected.map(String),context.actor]);
        await pinned(client,context);
        // Preserve only the non-PII approval fields required by the worker's completion fence.
        // delete_database plans have no effects, guest names, addresses or credentials.
        const preserved = await query(client,`UPDATE public.admin_audit_log SET metadata_json=jsonb_build_object(
          'schemaVersion',1,'requestId',metadata_json->'requestId','state','executing','plan',metadata_json->'plan',
          'confirmedAt',metadata_json->'confirmedAt','startedAt',metadata_json->'startedAt',
          'claimFingerprint',metadata_json->'claimFingerprint','leaseUntil',metadata_json->'leaseUntil',
          'databaseDeletion',jsonb_build_object('devicesRemoved',$5::int,'qrTokensRevoked',$6::int,
            'routerChanged',false,'automaticExpiryCleanupRetained',false))
          WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND action='router_maintenance_confirmed'
            AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$3::jsonb AND target_id=$4::text RETURNING id`,
          [context.approvalId,context.actor,JSON.stringify(plan),plan.registrationId,affected.length,tokenIds.length]);
        if (preserved.rows.length !== 1) fail('MAINTENANCE_AUDIT_UNCONFIRMED');
        const summary = { approvalId: context.approvalId,digest: plan.digest,devicesRemoved: affected.length,
          qrTokensRevoked: tokenIds.length,routerChanged: false,automaticExpiryCleanupRetained: false,
          observationalJobsInvalidated: interrupted.rows.length };
        const audit = await query(client,`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('authentik_user',$1,'guest_database_only_deleted','registration',$2,'success',$3::jsonb) RETURNING id`,
          [context.actor,String(plan.registrationId),JSON.stringify(summary)]);
        if (audit.rows.length !== 1) fail('MAINTENANCE_AUDIT_UNCONFIRMED');
        const remaining = await query(client,`SELECT EXISTS(
          SELECT 1 FROM public.registrations WHERE id=$1 UNION ALL SELECT 1 FROM public.registration_devices WHERE registration_id=$1
          UNION ALL SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1 UNION ALL SELECT 1 FROM public.email_otps WHERE registration_id=$1
          UNION ALL SELECT 1 FROM public.sms_otp_challenges WHERE registration_id=$1 UNION ALL SELECT 1 FROM public.guest_activation_operations WHERE registration_id=$1
          UNION ALL SELECT 1 FROM public.guest_access_operations WHERE registration_id=$1 UNION ALL SELECT 1 FROM public.guest_access_extensions WHERE registration_id=$1
          UNION ALL SELECT 1 FROM public.guest_access_reactivations WHERE registration_id=$1) AS present`,[plan.registrationId]);
        if (remaining.rows[0]?.present !== false) fail('MAINTENANCE_DATABASE_DELETION_UNCONFIRMED');
        await pinned(client,context); context.signal.throwIfAborted();
        await query(client,'COMMIT'); begun = false;
      } catch (error) {
        discard = true; if (begun) await query(client,'ROLLBACK').catch(() => undefined); throw error;
      } finally { client.release(discard); }
      await context.assertClaim();
      return { status: 'succeeded',action: 'delete_database',registrationId: plan.registrationId,digest: plan.digest,
        affectedDeviceIds: affected,routerChanged: false,databaseChanged: true };
    }
  });
}
