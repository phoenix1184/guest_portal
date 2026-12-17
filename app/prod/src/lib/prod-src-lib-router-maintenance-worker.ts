import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';

export type MaintenanceWorkerAction = 'adopt_router' | 'restore_router' | 'delete_database';
export type MaintenanceWorkerEffect = Readonly<{
  deviceId: number; username: string; previousRouterId: string | null; routerId: string | null;
  profile: string | null; endsAt: number | null; effect: 'update_database_reference' | 'create_router_account';
}>;
export type MaintenanceWorkerPlan = Readonly<{
  version: 1; action: MaintenanceWorkerAction; actor: string; registrationId: number; databaseVersion: string;
  createdAt: number; expiresAt: number; deviceIds: readonly number[]; effects: readonly MaintenanceWorkerEffect[];
  stateDigest: string; confirmationText: string; digest: string;
}>;
export type MaintenanceWorkerContext = Readonly<{
  approvalId: string; actor: string; plan: MaintenanceWorkerPlan; signal: AbortSignal; assertClaim: () => Promise<void>;
}>;
export type MaintenanceWorkerReceipt = Readonly<{
  status: 'succeeded' | 'needs_review'; action: MaintenanceWorkerAction; registrationId: number; digest: string;
  affectedDeviceIds: readonly number[]; routerChanged: boolean | null; databaseChanged: boolean | null;
}>;
const actions: MaintenanceWorkerAction[] = ['adopt_router','restore_router','delete_database'];
const hex = /^[a-f0-9]{64}$/;
function fail(code: string): never { throw new Error(code); }
function id(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= limit && !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}
function rid(value: unknown): boolean { return typeof value === 'string' && /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value); }
function parse(row: QueryResultRow): { approvalId: string; actor: string; plan: MaintenanceWorkerPlan } {
  if (!row || typeof row.id !== 'string' || row.id.trim() !== row.id || !/^[1-9][0-9]{0,18}$/.test(row.id) || BigInt(row.id) > 9223372036854775807n ||
      !text(row.actor_id,256) || row.actor_id.trim() !== row.actor_id || row.actor_id.startsWith('system:') ||
      Buffer.byteLength(JSON.stringify(row.metadata_json),'utf8') > 1048576) fail('MAINTENANCE_WORKER_PLAN_INVALID');
  const data = row.metadata_json, input = data?.plan as MaintenanceWorkerPlan | undefined, now = Date.now();
  if (!data || data.schemaVersion !== 1 || data.state !== 'execution_pending' || !Number.isSafeInteger(data.confirmedAt) ||
      !input || input.version !== 1 || !actions.includes(input.action) || input.actor !== row.actor_id || !id(input.registrationId) ||
      row.target_id !== String(input.registrationId) || !hex.test(input.databaseVersion) || !hex.test(input.stateDigest) || !hex.test(input.digest) ||
      !Number.isSafeInteger(input.createdAt) || input.createdAt < 0 || input.createdAt > now || !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= now || input.expiresAt <= input.createdAt || input.expiresAt-input.createdAt > 120000 ||
      data.confirmedAt < input.createdAt || data.confirmedAt >= input.expiresAt || data.confirmedAt > now ||
      !Array.isArray(input.deviceIds) || input.deviceIds.length > 1000 || !input.deviceIds.every(id) ||
      new Set(input.deviceIds).size !== input.deviceIds.length || !Array.isArray(input.effects) || input.effects.length > 1000 ||
      !text(input.confirmationText,2000)) fail('MAINTENANCE_WORKER_PLAN_INVALID');
  const seen = new Set<number>();
  const effects = input.effects.map((effect: MaintenanceWorkerEffect) => {
    if (!effect || !id(effect.deviceId) || seen.has(effect.deviceId) || !input.deviceIds.includes(effect.deviceId) || !text(effect.username,160) ||
        !new RegExp('^guest-' + input.registrationId + '-' + effect.deviceId + '-[a-f0-9]{8}$').test(effect.username) ||
        effect.previousRouterId !== null && !rid(effect.previousRouterId) || effect.routerId !== null && !rid(effect.routerId) ||
        effect.profile !== null && !text(effect.profile,128) || effect.endsAt !== null && (!Number.isSafeInteger(effect.endsAt) || effect.endsAt <= now)) fail('MAINTENANCE_WORKER_PLAN_INVALID');
    if (input.action === 'adopt_router' && (effect.effect !== 'update_database_reference' || effect.routerId === null || effect.profile !== null || effect.endsAt !== null) ||
        input.action === 'restore_router' && (effect.effect !== 'create_router_account' || effect.routerId !== null || effect.profile === null || effect.endsAt === null) ||
        input.action === 'delete_database') fail('MAINTENANCE_WORKER_PLAN_INVALID');
    seen.add(effect.deviceId);
    return Object.freeze({ deviceId: effect.deviceId, username: effect.username, previousRouterId: effect.previousRouterId,
      routerId: effect.routerId, profile: effect.profile, endsAt: effect.endsAt, effect: effect.effect });
  });
  if (input.action !== 'delete_database' && !effects.length) fail('MAINTENANCE_WORKER_PLAN_INVALID');
  const plan: MaintenanceWorkerPlan = Object.freeze({ version: 1, action: input.action, actor: input.actor, registrationId: input.registrationId,
    databaseVersion: input.databaseVersion, createdAt: input.createdAt, expiresAt: input.expiresAt, deviceIds: Object.freeze([...input.deviceIds]),
    effects: Object.freeze(effects), stateDigest: input.stateDigest, confirmationText: input.confirmationText, digest: input.digest });
  const digest = createHash('sha256').update(JSON.stringify([plan.version,plan.action,plan.actor,plan.registrationId,plan.databaseVersion,
    plan.createdAt,plan.expiresAt,plan.deviceIds,plan.effects.map(effect => [effect.deviceId,effect.username,effect.previousRouterId,effect.routerId,effect.profile,effect.endsAt,effect.effect]),
    plan.stateDigest,plan.confirmationText])).digest('hex');
  if (digest !== plan.digest) fail('MAINTENANCE_WORKER_PLAN_INVALID');
  return { approvalId: row.id, actor: row.actor_id, plan };
}

// Explicit runOnce integration only: no pool creation, polling timer or router access on construction.
// All domain handlers are mandatory. They must lock/reload state, validate this approval and call
// assertClaim immediately before side effects. Revalidation must account for the worker's own job.
// No handler may bypass existing deletion proofs or automatically retry uncertain router creation.
export function createRouterMaintenanceWorker(options: {
  pool: Pick<Pool,'connect'>; enabled?: boolean;
  revalidate: (context: MaintenanceWorkerContext) => Promise<void>;
  executors: Record<MaintenanceWorkerAction,(context: MaintenanceWorkerContext) => Promise<MaintenanceWorkerReceipt>>;
  onFailure?: (phase: 'claim' | 'execute' | 'finalize') => void;
}) {
  if (typeof options.revalidate !== 'function' || actions.some(action => typeof options.executors?.[action] !== 'function')) fail('MAINTENANCE_WORKER_CONFIGURATION_INVALID');
  let stopped = false, active: Promise<boolean> | null = null, controller: AbortController | null = null;
  function log(event: string, level: number, fields: Record<string, unknown>): void {
    try {
      console.log(JSON.stringify({ level, time: Date.now(), event, component: 'guest_maintenance', ...fields }));
    } catch { /* Logging must never change execution or persistence. */ }
  }
  function notify(phase: 'claim' | 'execute' | 'finalize') {
    log('router_maintenance_worker_failed', 50, { phase, outcome: 'unconfirmed' });
    try { options.onFailure?.(phase); } catch { /* No raw errors or private data. */ }
  }
  async function acquire(): Promise<PoolClient> {
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    const connection = options.pool.connect().then(client => { if (expired) { client.release(true); fail('MAINTENANCE_WORKER_ACQUIRE_TIMEOUT'); } return client; });
    try {
      return await Promise.race([connection,new Promise<PoolClient>((_resolve,reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('MAINTENANCE_WORKER_ACQUIRE_TIMEOUT')); },5000);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  async function query(client: PoolClient, sql: string, values: unknown[] = []) {
    return client.query({ text: sql, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function db(sql: string, values: unknown[] = []) {
    const client = await acquire(); let discard = true;
    try { const result = await query(client,sql,values); discard = false; return result; }
    finally { client.release(discard); }
  }
  async function claim(fingerprint: string) {
    const client = await acquire(); let discard = false;
    try {
      await query(client,'BEGIN'); await query(client,"SET LOCAL lock_timeout='3s'"); await query(client,"SET LOCAL statement_timeout='12s'");
      const candidates = await query(client,`SELECT a.id::text,a.actor_id,a.target_id,a.metadata_json FROM public.admin_audit_log a
        WHERE a.actor_type='authentik_user' AND a.result='success' AND a.action='router_maintenance_confirmed' AND a.target_type='registration'
          AND a.metadata_json->>'schemaVersion'='1' AND a.metadata_json->>'state'='execution_pending'
          AND CASE WHEN jsonb_typeof(a.metadata_json->'plan'->'expiresAt')='number' THEN (a.metadata_json->'plan'->>'expiresAt')::numeric ELSE 0 END>extract(epoch FROM clock_timestamp())*1000
          AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log other WHERE other.id<>a.id AND other.target_type='registration'
            AND other.target_id=a.target_id AND other.action='router_maintenance_confirmed' AND other.metadata_json->>'state' IN ('executing','needs_review'))
        ORDER BY a.occurred_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`);
      const candidate = candidates.rows[0];
      if (!candidate) { await query(client,'COMMIT'); return { job: null, processed: false }; }
      let parsed: ReturnType<typeof parse>;
      try { parsed = parse(candidate); }
      catch {
        await query(client,`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','needs_review','errorCode','MAINTENANCE_WORKER_PLAN_INVALID','completedAt',floor(extract(epoch FROM clock_timestamp())*1000)) WHERE id=$1::bigint AND metadata_json->>'state'='execution_pending'`,[candidate.id]);
        await query(client,'COMMIT');
        log('router_maintenance_plan_rejected', 40, { phase: 'claim', outcome: 'needs_review', code: 'MAINTENANCE_WORKER_PLAN_INVALID' }); return { job: null, processed: true };
      }
      const lock = await query(client,'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',[parsed.plan.registrationId]);
      if (lock.rows[0]?.locked !== true || stopped) { await query(client,'COMMIT'); return { job: null, processed: false }; }
      const other = await query(client,`SELECT 1 FROM public.admin_audit_log WHERE id<>$1::bigint AND target_type='registration' AND target_id=$2::text
        AND action='router_maintenance_confirmed' AND metadata_json->>'state' IN ('executing','needs_review') LIMIT 1`,[parsed.approvalId,parsed.plan.registrationId]);
      if (other.rows.length) { await query(client,'COMMIT'); return { job: null, processed: false }; }
      const saved = await query(client,`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','executing','claimFingerprint',$2::text,
        'leaseUntil',floor(extract(epoch FROM clock_timestamp())*1000)+120000,'startedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3 AND result='success' AND action='router_maintenance_confirmed'
          AND metadata_json->>'state'='execution_pending' AND metadata_json->'plan'=$4::jsonb
          AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`,
        [parsed.approvalId,fingerprint,parsed.actor,JSON.stringify(parsed.plan)]);
      await query(client,'COMMIT'); return { job: saved.rows.length === 1 ? parsed : null, processed: saved.rows.length === 1 };
    } catch (error) { discard = true; await query(client,'ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(discard); }
  }
  async function run(): Promise<boolean> {
    let swept = false;
    const fingerprint = createHash('sha256').update(randomUUID()).digest('hex');
    let claimed: Awaited<ReturnType<typeof claim>>;
    try {
      const expired = await db(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object(
        'state',CASE WHEN metadata_json->>'state'='executing' THEN 'needs_review' ELSE 'expired' END,
        'errorCode',CASE WHEN metadata_json->>'state'='executing' THEN 'MAINTENANCE_WORKER_INTERRUPTED' ELSE 'MAINTENANCE_PLAN_EXPIRED' END,
        'completedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        WHERE actor_type='authentik_user' AND action='router_maintenance_confirmed' AND target_type='registration' AND metadata_json->>'schemaVersion'='1'
          AND ((metadata_json->>'state'='executing' AND CASE WHEN jsonb_typeof(metadata_json->'leaseUntil')='number' THEN (metadata_json->>'leaseUntil')::numeric ELSE 0 END<=extract(epoch FROM clock_timestamp())*1000)
          OR (metadata_json->>'state'='execution_pending' AND CASE WHEN jsonb_typeof(metadata_json->'plan'->'expiresAt')='number' THEN (metadata_json->'plan'->>'expiresAt')::numeric ELSE 0 END<=extract(epoch FROM clock_timestamp())*1000)) RETURNING id`);
      swept = expired.rows.length > 0;
      if (swept) log('router_maintenance_stale_jobs_retired', 40, { phase: 'retire', affectedJobs: expired.rows.length, outcome: 'expired_or_needs_review' });
      if (stopped) return swept;
      claimed = await claim(fingerprint);
    } catch { notify('claim'); return swept; }
    const job = claimed.job;
    if (!job) return swept || claimed.processed;
    const startedAt = Date.now();
    const identity = { approvalId: job.approvalId, action: job.plan.action, registrationId: job.plan.registrationId };
    log('router_maintenance_job_started', 30, { ...identity, phase: 'revalidate', outcome: 'started',
      selectedDevices: job.plan.deviceIds.length, plannedEffects: job.plan.effects.length });
    let phase: 'revalidate' | 'execute' | 'validate_receipt' = 'revalidate';
    const abort = new AbortController(); controller = abort;
    const remaining = job.plan.expiresAt-Date.now();
    const signal = AbortSignal.any([abort.signal,AbortSignal.timeout(Math.max(1,Math.min(90000,remaining)))]);
    async function assertClaim(): Promise<void> {
      signal.throwIfAborted(); if (stopped || Date.now() >= job!.plan.expiresAt) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
      const current = await db(`SELECT id FROM public.admin_audit_log WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3
        AND action='router_maintenance_confirmed' AND result='success' AND metadata_json->>'state'='executing'
        AND metadata_json->>'claimFingerprint'=$2 AND metadata_json->'plan'=$4::jsonb
        AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000`,
        [job!.approvalId,fingerprint,job!.actor,JSON.stringify(job!.plan)]);
      signal.throwIfAborted(); if (current.rows.length !== 1) fail('MAINTENANCE_WORKER_CLAIM_INVALID');
    }
    const context: MaintenanceWorkerContext = Object.freeze({ ...job, signal, assertClaim });
    let state: 'succeeded' | 'needs_review' = 'needs_review';
    let summary: { confirmedAffectedDevices: number | null; routerChanged: boolean | null; databaseChanged: boolean | null } = { confirmedAffectedDevices: null, routerChanged: null, databaseChanged: null };
    try {
      await assertClaim(); await options.revalidate(context); await assertClaim();
      phase = 'execute';
      const receipt = await options.executors[job.plan.action](context);
      phase = 'validate_receipt';
      await assertClaim();
      const expected = job.plan.action === 'delete_database' ? [...job.plan.deviceIds] : job.plan.effects.map(effect => effect.deviceId);
      if (!receipt || !['succeeded','needs_review'].includes(receipt.status) || receipt.action !== job.plan.action || receipt.registrationId !== job.plan.registrationId ||
          receipt.digest !== job.plan.digest || !Array.isArray(receipt.affectedDeviceIds) || receipt.affectedDeviceIds.length > 1000 ||
          !receipt.affectedDeviceIds.every(value => id(value) && expected.includes(value)) || new Set(receipt.affectedDeviceIds).size !== receipt.affectedDeviceIds.length ||
          ![true,false,null].includes(receipt.routerChanged) || ![true,false,null].includes(receipt.databaseChanged)) fail('MAINTENANCE_WORKER_RESULT_INVALID');
      if (receipt.status === 'succeeded' && (JSON.stringify([...receipt.affectedDeviceIds].sort((a,b) => a-b)) !== JSON.stringify(expected.sort((a,b) => a-b)) ||
          receipt.databaseChanged !== true || receipt.routerChanged !== (job.plan.action === 'restore_router'))) fail('MAINTENANCE_WORKER_RESULT_INVALID');
      state = receipt.status; summary = { confirmedAffectedDevices: receipt.affectedDeviceIds.length, routerChanged: receipt.routerChanged, databaseChanged: receipt.databaseChanged };
    } catch {
      log('router_maintenance_execution_unconfirmed', 50, { ...identity, phase, outcome: 'unconfirmed', durationMs: Date.now()-startedAt });
      notify('execute');
    }
    try {
      const saved = await db(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state',$5::text,'result',$6::jsonb,
        'errorCode',$7::text,'completedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3 AND action='router_maintenance_confirmed'
          AND metadata_json->>'state'='executing' AND metadata_json->>'claimFingerprint'=$2 AND metadata_json->'plan'=$4::jsonb
          AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`,
        [job.approvalId,fingerprint,job.actor,JSON.stringify(job.plan),state,JSON.stringify(summary),state === 'succeeded' ? null : 'MAINTENANCE_EXECUTION_UNCONFIRMED']);
      if (saved.rows.length !== 1) {
        log('router_maintenance_completion_unconfirmed', 50, { ...identity, phase: 'finalize', outcome: 'unconfirmed', durationMs: Date.now()-startedAt });
        notify('finalize');
      } else {
        log('router_maintenance_job_completed', state === 'succeeded' ? 30 : 40,
          { ...identity, phase: 'finalize', outcome: state, ...summary, durationMs: Date.now()-startedAt });
      }
    } catch {
      log('router_maintenance_completion_unconfirmed', 50, { ...identity, phase: 'finalize', outcome: 'unconfirmed', durationMs: Date.now()-startedAt });
      notify('finalize');
    }
    return true;
  }
  return Object.freeze({
    runOnce(): Promise<boolean> {
      if (stopped || options.enabled !== true) return Promise.resolve(false);
      if (!active) active = run().finally(() => { active = null; controller = null; });
      return active;
    },
    async stop(): Promise<void> { stopped = true; controller?.abort(new Error('MAINTENANCE_WORKER_STOPPED')); if (active) await active; }
  });
}
