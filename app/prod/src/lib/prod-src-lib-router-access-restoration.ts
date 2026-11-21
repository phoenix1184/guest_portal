import type { Pool, PoolClient } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { compareRouterState } from './prod-src-lib-router-reconciliation.js';
import type { MaintenanceWorkerContext, MaintenanceWorkerReceipt } from './prod-src-lib-router-maintenance-worker.js';
import { loadMaintenanceWorkerDatabaseState, assertMaintenanceWorkerState } from './prod-src-lib-router-maintenance-state.js';

export type RestoredRouterAccount = Readonly<{ id: string; username: string; profile: string; limitUptimeSeconds: number; expiresAt?: string | null }>;
type Encrypted = { ciphertext: string; iv: string; tag: string };
type SecretRow = Encrypted & { device_id: number; username: string; router_id: string | null; profile: string; ends_ms: number };
function fail(code: string): never { throw new Error(code); }
function routerId(value: unknown): value is string { return typeof value === 'string' && /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value); }

// Private worker capability. Router functions must be bounded, abort-aware and single-attempt.
// Keep the existing transport test guard; never expose these capabilities through request bodies.
// A session advisory lock spans router IO, but no SQL transaction spans network calls.
// Router writes cannot be rolled back: interrupted or uncertain creation requires review.
export function createRouterAccessRestoration(options: {
  pool: Pick<Pool,'connect'>;
  snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
  lookup: (username: string, signal: AbortSignal) => Promise<readonly RestoredRouterAccount[]>;
  create: (input: { username: string; password: string; profile: string; limitUptime: string; comment: string }, signal: AbortSignal) => Promise<RestoredRouterAccount>;
  decrypt: (encrypted: Encrypted) => string;
}) {
  if (typeof options.pool.connect !== 'function' || [options.snapshot,options.lookup,options.create,options.decrypt].some(value => typeof value !== 'function')) fail('MAINTENANCE_RESTORATION_CONFIGURATION_INVALID');
  async function query(client: PoolClient, text: string, values: unknown[] = []) {
    return client.query({ text,values,query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function acquire(signal: AbortSignal): Promise<PoolClient> {
    signal.throwIfAborted(); let expired = false, timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
    const connection = options.pool.connect().then(client => { if (expired) { client.release(true); fail('MAINTENANCE_RESTORATION_ACQUIRE_TIMEOUT'); } return client; });
    const deadline = new Promise<PoolClient>((_resolve,reject) => {
      abort = () => { expired = true; reject(new Error('MAINTENANCE_RESTORATION_ABORTED')); };
      timer = setTimeout(() => { expired = true; reject(new Error('MAINTENANCE_RESTORATION_ACQUIRE_TIMEOUT')); },5000);
      signal.addEventListener('abort',abort,{ once: true }); if (signal.aborted) abort();
    });
    try { return await Promise.race([connection,deadline]); }
    catch (error) { expired = true; throw error; }
    finally { if (timer !== undefined) clearTimeout(timer); if (abort) signal.removeEventListener('abort',abort); }
  }
  return Object.freeze({
    async execute(context: MaintenanceWorkerContext): Promise<MaintenanceWorkerReceipt> {
      const plan = context.plan;
      if (plan.action !== 'restore_router' || !plan.effects.length || plan.effects.some(effect => effect.effect !== 'create_router_account' ||
          effect.routerId !== null || effect.profile === null || effect.endsAt === null)) fail('MAINTENANCE_RESTORATION_PLAN_INVALID');
      await context.assertClaim(); context.signal.throwIfAborted();
      const client = await acquire(context.signal);
      let locked = false, begun = false, discard = false, secret = '', fingerprint: string | null = null;
      const created = new Map<string,{ account: RestoredRouterAccount; maxSeconds: number; endsAt: number }>();
      async function pinned(): Promise<void> {
        context.signal.throwIfAborted();
        const selected = await query(client,`SELECT metadata_json->>'claimFingerprint' AS fingerprint FROM public.admin_audit_log
          WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND result='success' AND action='router_maintenance_confirmed'
            AND target_type='registration' AND target_id=$3::text AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$4::jsonb
            AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
            AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000`,
          [context.approvalId,context.actor,plan.registrationId,JSON.stringify(plan)]);
        const current: unknown = selected.rows[0]?.fingerprint;
        if (selected.rows.length !== 1 || typeof current !== 'string' || !/^[a-f0-9]{64}$/.test(current) || fingerprint !== null && fingerprint !== current) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
        fingerprint = current; context.signal.throwIfAborted();
      }
      function originalView(snapshot: RouterSnapshot): RouterSnapshot {
        compareRouterState([],snapshot);
        for (const effect of plan.effects) {
          const known = created.get(effect.username), users = snapshot.users.filter(entry => entry.username === effect.username);
          if (known ? users.length !== 1 || users[0].id !== known.account.id : users.length !== 0 ||
              snapshot.sessions.some(entry => entry.username === effect.username) || snapshot.cookies.some(entry => entry.username === effect.username)) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
        }
        return { users: snapshot.users.filter(entry => !created.has(entry.username)),
          sessions: snapshot.sessions.filter(entry => !created.has(entry.username)), cookies: snapshot.cookies.filter(entry => !created.has(entry.username)) };
      }
      async function evidence() {
        await pinned();
        const snapshot = await options.snapshot(context.signal);
        context.signal.throwIfAborted();
        return { snapshot: originalView(snapshot),checkedAt: Date.now() };
      }
      async function transaction<T>(proof: { snapshot: RouterSnapshot; checkedAt: number }, work: () => Promise<T>): Promise<T> {
        await pinned();
        try {
          await query(client,'BEGIN'); begun = true;
          await query(client,"SET LOCAL lock_timeout='3s'"); await query(client,"SET LOCAL statement_timeout='12s'");
          await query(client,"SET LOCAL idle_in_transaction_session_timeout='15s'");
          const state = await loadMaintenanceWorkerDatabaseState(client,context);
          assertMaintenanceWorkerState(context,state,proof);
          const result = await work();
          await pinned(); context.signal.throwIfAborted();
          await query(client,'COMMIT'); begun = false; return result;
        } catch (error) {
          if (begun) { await query(client,'ROLLBACK').catch(() => { discard = true; }); begun = false; }
          throw error;
        }
      }
      async function progress(deviceId: number, expected: string | null, step: { state: string; at: number; routerId?: string; limitUptimeSeconds?: number }): Promise<void> {
        await pinned();
        const changed = await query(client,`UPDATE public.admin_audit_log SET metadata_json=jsonb_set(metadata_json,'{restoration}',
          COALESCE(metadata_json->'restoration','{}'::jsonb)||jsonb_build_object($5::text,$6::jsonb),true)
          WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND action='router_maintenance_confirmed' AND result='success'
            AND metadata_json->>'state'='executing' AND metadata_json->'plan'=$3::jsonb AND metadata_json->>'claimFingerprint'=$4
            AND (metadata_json->'restoration' IS NULL OR jsonb_typeof(metadata_json->'restoration')='object')
            AND CASE WHEN $7::text IS NULL THEN NOT(COALESCE(metadata_json->'restoration','{}'::jsonb) ? $5::text)
              ELSE metadata_json->'restoration'->($5::text)->>'state'=$7::text END
            AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
            AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`,
          [context.approvalId,context.actor,JSON.stringify(plan),fingerprint,String(deviceId),JSON.stringify(step),expected]);
        if (changed.rows.length !== 1) fail('MAINTENANCE_RESTORATION_STEP_UNCONFIRMED');
      }
      function account(value: RestoredRouterAccount, username: string, profile: string, maximum: number, expectedEndsAt: number): void {
        if (!value || !routerId(value.id) || value.username !== username || value.profile !== profile ||
            !Number.isSafeInteger(value.limitUptimeSeconds) || value.limitUptimeSeconds < 1 || value.limitUptimeSeconds > maximum) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
        if (!Number.isSafeInteger(expectedEndsAt) || !Number.isFinite(new Date(expectedEndsAt).getTime()) ||
            value.expiresAt !== new Date(expectedEndsAt).toISOString()) fail('MAINTENANCE_RESTORATION_EXPIRY_UNCONFIRMED');
      }
      async function verify(username: string, known: { account: RestoredRouterAccount; maxSeconds: number; endsAt: number }): Promise<void> {
        await pinned();
        const values = await options.lookup(username,context.signal);
        if (!Array.isArray(values) || values.length !== 1) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
        account(values[0],username,known.account.profile,known.maxSeconds,known.endsAt);
        if (values[0].id !== known.account.id) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      }
      try {
        const database = await query(client,'SELECT current_database() AS name');
        if (!['guest_portal','guest_portal_test'].includes(database.rows[0]?.name)) fail('MAINTENANCE_DATABASE_INVALID');
        locked = (await query(client,'SELECT pg_try_advisory_lock($1::bigint) AS locked',[plan.registrationId])).rows[0]?.locked === true;
        if (!locked) fail('MAINTENANCE_OPERATION_IN_PROGRESS');
        await pinned();
        const before = await evidence();
        const credentials = await transaction(before,async () => {
          const selected = await query(client,`SELECT device_id,mikrotik_username AS username,mikrotik_user_id AS router_id,profile,
            password_ciphertext AS ciphertext,password_iv AS iv,password_tag AS tag,
            floor(extract(epoch FROM ends_at)*1000)::double precision AS ends_ms
            FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=ANY($2::int[]) AND active=true
            ORDER BY device_id LIMIT 1001 FOR SHARE`,[plan.registrationId,plan.effects.map(effect => effect.deviceId)]);
          if (selected.rows.length !== plan.effects.length || new Set(selected.rows.map(row => Number(row.device_id))).size !== plan.effects.length) fail('MAINTENANCE_PLAN_CHANGED');
          const records = selected.rows as SecretRow[];
          for (const effect of plan.effects) {
            const row = records.find(value => Number(value.device_id) === effect.deviceId);
            if (!row || row.username !== effect.username || row.router_id !== effect.previousRouterId || row.profile !== effect.profile ||
                !Number.isSafeInteger(row.ends_ms) || effect.endsAt! > row.ends_ms ||
                typeof row.ciphertext !== 'string' || row.ciphertext.length < 4 || row.ciphertext.length > 2048 ||
                typeof row.iv !== 'string' || row.iv.length !== 16 || typeof row.tag !== 'string' || row.tag.length !== 24) fail('MAINTENANCE_CREDENTIALS_UNAVAILABLE');
          }
          return records;
        });
        for (const effect of plan.effects) {
          const proof = await evidence();
          const existing = await options.lookup(effect.username,context.signal);
          if (!Array.isArray(existing) || existing.length !== 0) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
          const encrypted = credentials.find(row => Number(row.device_id) === effect.deviceId);
          if (!encrypted) fail('MAINTENANCE_CREDENTIALS_UNAVAILABLE');
          try { secret = options.decrypt({ ciphertext: encrypted.ciphertext,iv: encrypted.iv,tag: encrypted.tag }); }
          catch { fail('MAINTENANCE_CREDENTIALS_UNAVAILABLE'); }
          if (typeof secret !== 'string' || !secret.length || secret.length > 1024) fail('MAINTENANCE_CREDENTIALS_UNAVAILABLE');
          await transaction(proof,() => progress(effect.deviceId,null,{ state: 'creation_started',at: Date.now() }));
          await pinned();
          const seconds = Math.floor((effect.endsAt!-Date.now())/1000);
          if (seconds < 1) fail('MAINTENANCE_ACCESS_NOT_ACTIVE');
          let result: RestoredRouterAccount;
          try {
            result = await options.create({ username: effect.username,password: secret,profile: effect.profile!,limitUptime: seconds + 's',
              comment: 'guest-maintenance:' + context.approvalId + ':' + effect.deviceId + ' | gp-expiry-v1=' + new Date(effect.endsAt!).toISOString() },context.signal);
          } catch { fail('MAINTENANCE_ROUTER_CREATE_UNCERTAIN'); }
          finally { secret = ''; }
          account(result,effect.username,effect.profile!,seconds,effect.endsAt!);
          const known = { account: result,maxSeconds: seconds,endsAt: effect.endsAt! };
          await verify(effect.username,known);
          await progress(effect.deviceId,'creation_started',{ state: 'router_confirmed',at: Date.now(),routerId: result.id,limitUptimeSeconds: result.limitUptimeSeconds });
          created.set(effect.username,known);
        }
        for (const [username,known] of created) await verify(username,known);
        const finalEvidence = await evidence();
        await transaction(finalEvidence,async () => {
          const targets = plan.effects.map(effect => ({ device_id: effect.deviceId,username: effect.username,
            previous_router_id: effect.previousRouterId,new_router_id: created.get(effect.username)!.account.id,profile: effect.profile }));
          const encoded = JSON.stringify(targets);
          if (Buffer.byteLength(encoded,'utf8') > 1048576) fail('MAINTENANCE_TARGET_TOO_LARGE');
          const updated = await query(client,`WITH targets AS (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text,profile text)
          ) UPDATE public.hotspot_logins h SET mikrotik_user_id=t.new_router_id FROM targets t
            WHERE h.registration_id=$1 AND h.device_id=t.device_id AND h.mikrotik_username=t.username AND h.profile=t.profile AND h.active=true
              AND h.mikrotik_user_id IS NOT DISTINCT FROM t.previous_router_id RETURNING h.device_id`,[plan.registrationId,encoded]);
          if (updated.rows.length !== plan.effects.length || new Set(updated.rows.map(row => Number(row.device_id))).size !== plan.effects.length) fail('MAINTENANCE_PLAN_CHANGED');
          await query(client,`WITH targets AS (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text,profile text)
          ) UPDATE public.guest_activation_operations a SET mikrotik_user_id=t.new_router_id,status='succeeded',
              completed_at=COALESCE(a.completed_at,clock_timestamp()),next_attempt_at=NULL,last_error_code=NULL,
              updated_at=clock_timestamp() FROM targets t
            WHERE a.registration_id=$1 AND a.device_id=t.device_id AND a.mikrotik_username=t.username
              AND (a.status='succeeded' OR (a.status='retry_pending' AND a.last_error_code='ACTIVATION_LOOKUP_FAILED'))
              AND a.mikrotik_user_id IS NOT DISTINCT FROM t.previous_router_id AND a.profile=t.profile
              AND a.cancellation_requested_at IS NULL
              AND a.router_create_state='confirmed' AND a.claim_token IS NULL AND a.lease_until IS NULL`,[plan.registrationId,encoded]);
          await query(client,`WITH targets AS (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text,profile text)
          ) UPDATE public.guest_access_reactivation_targets t SET mikrotik_user_id=w.new_router_id,router_confirmed_at=clock_timestamp()
            FROM targets w,public.guest_access_reactivations a WHERE a.id=t.reactivation_id AND a.registration_id=$1 AND a.status='succeeded'
              AND t.device_id=w.device_id AND t.mikrotik_username=w.username AND t.router_create_state='confirmed'`,[plan.registrationId,encoded]);
          const checked = await query(client,`WITH targets AS (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(device_id int,username text,previous_router_id text,new_router_id text,profile text)
          ) SELECT h.device_id FROM public.hotspot_logins h JOIN targets t ON t.device_id=h.device_id AND t.username=h.mikrotik_username
            WHERE h.registration_id=$1 AND h.mikrotik_user_id=t.new_router_id AND h.profile=t.profile AND h.active=true`,[plan.registrationId,encoded]);
          if (checked.rows.length !== plan.effects.length) fail('MAINTENANCE_RESTORATION_UNCONFIRMED');
          for (const effect of plan.effects) await progress(effect.deviceId,'router_confirmed',{
            state: 'database_confirmed',at: Date.now(),routerId: created.get(effect.username)!.account.id });
          const saved = await query(client,`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
            VALUES('authentik_user',$1,'router_access_restored','registration',$2,'success',$3::jsonb) RETURNING id`,
            [context.actor,String(plan.registrationId),JSON.stringify({ approvalId: context.approvalId,digest: plan.digest,devices: plan.effects.length,deadlineExtended: false })]);
          if (saved.rows.length !== 1) fail('MAINTENANCE_AUDIT_UNCONFIRMED');
        });
      } catch (error) {
        discard = true; throw error;
      } finally {
        secret = '';
        if (begun) await query(client,'ROLLBACK').catch(() => { discard = true; });
        if (locked) {
          try { if ((await query(client,'SELECT pg_advisory_unlock($1::bigint) AS unlocked',[plan.registrationId])).rows[0]?.unlocked !== true) discard = true; }
          catch { discard = true; }
        }
        client.release(discard);
      }
      await context.assertClaim();
      return { status: 'succeeded',action: 'restore_router',registrationId: plan.registrationId,digest: plan.digest,
        affectedDeviceIds: plan.effects.map(effect => effect.deviceId),routerChanged: true,databaseChanged: true };
    }
  });
}
