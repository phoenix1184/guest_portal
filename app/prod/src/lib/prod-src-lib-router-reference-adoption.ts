import type { Pool, PoolClient } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import type { MaintenanceWorkerContext, MaintenanceWorkerReceipt } from './prod-src-lib-router-maintenance-worker.js';
import { loadMaintenanceWorkerDatabaseState, assertMaintenanceWorkerState } from './prod-src-lib-router-maintenance-state.js';

function fail(code: string): never { throw new Error(code); }
const referenceSql = `WITH targets AS (
  SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text)
)
SELECT 'login' AS source_kind,h.id::text AS source_id,h.device_id,h.mikrotik_username AS username,h.mikrotik_user_id AS router_id
  FROM public.hotspot_logins h JOIN targets t ON t.device_id=h.device_id AND t.username=h.mikrotik_username WHERE h.registration_id=$1
UNION ALL SELECT 'activation',a.id::text,a.device_id,a.mikrotik_username,a.mikrotik_user_id
  FROM public.guest_activation_operations a JOIN targets t ON t.device_id=a.device_id AND t.username=a.mikrotik_username
  WHERE a.registration_id=$1 AND a.status='succeeded' AND a.router_create_state='confirmed' AND a.claim_token IS NULL AND a.lease_until IS NULL
UNION ALL SELECT 'reactivation',a.id::text,t.device_id,t.mikrotik_username,t.mikrotik_user_id
  FROM public.guest_access_reactivation_targets t JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
  JOIN targets wanted ON wanted.device_id=t.device_id AND wanted.username=t.mikrotik_username
  WHERE a.registration_id=$1 AND a.status='succeeded' AND t.router_create_state='confirmed'
ORDER BY source_kind,source_id,device_id LIMIT 10001`;

// Constructor is IO-free. The runtime must supply its existing bounded snapshot capability.
// No router write capability is accepted by this handler. No retry or own polling is started.
export function createRouterReferenceAdoption(options: {
  pool: Pick<Pool,'connect'>; snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
}) {
  if (typeof options.snapshot !== 'function' || typeof options.pool.connect !== 'function') fail('MAINTENANCE_ADOPTION_CONFIGURATION_INVALID');
  async function acquire(signal: AbortSignal): Promise<PoolClient> {
    signal.throwIfAborted();
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const connection = options.pool.connect().then(client => {
      if (expired) { client.release(true); fail('MAINTENANCE_ADOPTION_ACQUIRE_TIMEOUT'); }
      return client;
    });
    const deadline = new Promise<PoolClient>((_resolve,reject) => {
      abort = () => { expired = true; reject(new Error('MAINTENANCE_ADOPTION_ABORTED')); };
      timer = setTimeout(() => { expired = true; reject(new Error('MAINTENANCE_ADOPTION_ACQUIRE_TIMEOUT')); },5000);
      signal.addEventListener('abort',abort,{ once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([connection,deadline]); }
    catch (error) { expired = true; throw error; }
    finally { if (timer !== undefined) clearTimeout(timer); if (abort) signal.removeEventListener('abort',abort); }
  }
  async function query(client: PoolClient, text: string, values: unknown[] = []) {
    return client.query({ text,values,query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function pinned(client: PoolClient, context: MaintenanceWorkerContext): Promise<void> {
    context.signal.throwIfAborted();
    const result = await query(client,`SELECT id FROM public.admin_audit_log WHERE id=$1::bigint AND actor_type='authentik_user'
      AND actor_id=$2 AND action='router_maintenance_confirmed' AND result='success' AND target_type='registration' AND target_id=$3::text
      AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$4::jsonb
      AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
      AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000`,
      [context.approvalId,context.actor,context.plan.registrationId,JSON.stringify(context.plan)]);
    if (result.rows.length !== 1) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
  }
  async function inspected<T>(context: MaintenanceWorkerContext, work: (client: PoolClient) => Promise<T>): Promise<T> {
    await context.assertClaim(); context.signal.throwIfAborted();
    const snapshot = await options.snapshot(context.signal);
    const evidence = { snapshot,checkedAt: Date.now() };
    context.signal.throwIfAborted();
    const client = await acquire(context.signal); let discard = false;
    let result: T;
    try {
      context.signal.throwIfAborted();
      await query(client,'BEGIN'); await query(client,"SET LOCAL lock_timeout='3s'");
      await query(client,"SET LOCAL statement_timeout='12s'"); await query(client,"SET LOCAL idle_in_transaction_session_timeout='15s'");
      const state = await loadMaintenanceWorkerDatabaseState(client,context);
      assertMaintenanceWorkerState(context,state,evidence);
      await pinned(client,context);
      result = await work(client);
      context.signal.throwIfAborted(); await pinned(client,context);
      await query(client,'COMMIT');
    } catch (error) {
      discard = true; await query(client,'ROLLBACK').catch(() => undefined); throw error;
    } finally { client.release(discard); }
    await context.assertClaim();
    return result;
  }
  return Object.freeze({
    async revalidate(context: MaintenanceWorkerContext): Promise<void> {
      await inspected(context,async () => undefined);
    },
    async execute(context: MaintenanceWorkerContext): Promise<MaintenanceWorkerReceipt> {
      if (context.plan.action !== 'adopt_router' || !context.plan.effects.length ||
          context.plan.effects.some(effect => effect.effect !== 'update_database_reference' || effect.routerId === null)) fail('MAINTENANCE_ADOPTION_PLAN_INVALID');
      return inspected(context,async client => {
        const effects = context.plan.effects;
        const targets = effects.map(effect => ({ device_id: effect.deviceId,username: effect.username,
          previous_router_id: effect.previousRouterId,new_router_id: effect.routerId }));
        const encoded = JSON.stringify(targets);
        if (Buffer.byteLength(encoded,'utf8') > 1048576) fail('MAINTENANCE_TARGET_TOO_LARGE');
        const wanted = new Map(effects.map(effect => [effect.deviceId,effect]));
        const before = await query(client,referenceSql,[context.plan.registrationId,encoded]);
        if (before.rows.length > 10000 || before.rows.some(row => {
          const effect = wanted.get(Number(row.device_id));
          return !effect || row.username !== effect.username || row.router_id !== effect.previousRouterId && row.router_id !== effect.routerId;
        })) fail('MAINTENANCE_IDENTITY_CONFLICT');
        await pinned(client,context);
        const updated = await query(client,`WITH targets AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text)
        ) UPDATE public.hotspot_logins h SET mikrotik_user_id=t.new_router_id FROM targets t
          WHERE h.registration_id=$1 AND h.device_id=t.device_id AND h.mikrotik_username=t.username AND h.active=true
            AND h.mikrotik_user_id IS NOT DISTINCT FROM t.previous_router_id RETURNING h.device_id`,[context.plan.registrationId,encoded]);
        if (updated.rows.length !== effects.length || new Set(updated.rows.map(row => Number(row.device_id))).size !== effects.length) fail('MAINTENANCE_PLAN_CHANGED');
        await query(client,`WITH targets AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text)
        ) UPDATE public.guest_activation_operations a SET mikrotik_user_id=t.new_router_id,updated_at=clock_timestamp() FROM targets t
          WHERE a.registration_id=$1 AND a.device_id=t.device_id AND a.mikrotik_username=t.username
            AND a.status='succeeded' AND a.router_create_state='confirmed' AND a.claim_token IS NULL AND a.lease_until IS NULL`,[context.plan.registrationId,encoded]);
        await query(client,`WITH targets AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text)
        ) UPDATE public.guest_access_reactivation_targets t SET mikrotik_user_id=w.new_router_id,router_confirmed_at=clock_timestamp()
          FROM targets w,public.guest_access_reactivations a WHERE a.id=t.reactivation_id AND a.registration_id=$1 AND a.status='succeeded'
            AND t.device_id=w.device_id AND t.mikrotik_username=w.username AND t.router_create_state='confirmed'`,[context.plan.registrationId,encoded]);
        const after = await query(client,referenceSql,[context.plan.registrationId,encoded]);
        if (after.rows.length !== before.rows.length || after.rows.some(row => {
          const effect = wanted.get(Number(row.device_id));
          return !effect || row.username !== effect.username || row.router_id !== effect.routerId;
        })) fail('MAINTENANCE_ADOPTION_UNCONFIRMED');
        const metadata = { approvalId: context.approvalId,digest: context.plan.digest,
          changes: targets,previousReferences: before.rows,routerChanged: false };
        if (Buffer.byteLength(JSON.stringify(metadata),'utf8') > 1048576) fail('MAINTENANCE_TARGET_TOO_LARGE');
        context.signal.throwIfAborted();
        const audit = await query(client,`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          SELECT 'authentik_user',$1,'router_reference_adopted','registration',$2,'success',$3::jsonb
          WHERE EXISTS(SELECT 1 FROM public.admin_audit_log a WHERE a.id=$4::bigint AND a.actor_type='authentik_user' AND a.actor_id=$1
            AND a.action='router_maintenance_confirmed' AND a.result='success' AND a.target_type='registration' AND a.target_id=$2
            AND a.metadata_json->>'state'='executing' AND a.metadata_json->'plan'=$5::jsonb
            AND (a.metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
            AND (a.metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000) RETURNING id`,
          [context.actor,String(context.plan.registrationId),JSON.stringify(metadata),context.approvalId,JSON.stringify(context.plan)]);
        if (audit.rows.length !== 1) fail('MAINTENANCE_AUDIT_UNCONFIRMED');
        return { status: 'succeeded' as const,action: 'adopt_router' as const,registrationId: context.plan.registrationId,
          digest: context.plan.digest,affectedDeviceIds: effects.map(effect => effect.deviceId),routerChanged: false,databaseChanged: true };
      });
    }
  });
}
