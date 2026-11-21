import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { createRouterImportDatabase, type RouterImportContext } from './prod-src-lib-router-import-database.js';
import { createRouterMaintenanceTransport } from './prod-src-lib-router-maintenance-transport.js';
import type { MikroTikClientConfig } from './prod-src-lib-mikrotik-client.js';

type Plan = Readonly<{ version: 1; actor: string; registrationId: number; targets: readonly Readonly<{ username: string; routerId: string }>[]; createdAt: number; expiresAt: number; confirmationText: string; digest: string }>;
type Job = Readonly<{ approvalId: string; actor: string; plan: Plan }>;
type Executor = ReturnType<typeof createRouterImportDatabase>['execute'];
type FailurePhase = 'claim' | 'execute' | 'finalize';
function fail(code: string): never { throw new Error(code); }
function validId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
function parse(row: QueryResultRow): Job {
  const data = row.metadata_json, input = data?.plan, at = Date.now();
  if (typeof row.id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(row.id) || BigInt(row.id) > 9223372036854775807n ||
      typeof row.actor_id !== 'string' || !row.actor_id.trim() || row.actor_id.trim() !== row.actor_id || row.actor_id.length > 256 || row.actor_id.startsWith('system:') || /[\x00-\x1f\x7f]/.test(row.actor_id) ||
      !data || Buffer.byteLength(JSON.stringify(data)) > 1048576 || data.schemaVersion !== 1 || data.state !== 'execution_pending' ||
      typeof data.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(data.requestId) ||
      !input || input.version !== 1 || input.actor !== row.actor_id || !validId(input.registrationId) || row.target_id !== String(input.registrationId) ||
      !Number.isSafeInteger(input.createdAt) || input.createdAt < 0 || input.createdAt > at || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= at ||
      input.expiresAt <= input.createdAt || input.expiresAt - input.createdAt > 120000 || !Number.isSafeInteger(data.confirmedAt) ||
      data.confirmedAt < input.createdAt || data.confirmedAt >= input.expiresAt || data.confirmedAt > at ||
      !Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 100 || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest)) fail('ROUTER_IMPORT_WORKER_PLAN_INVALID');
  const devices = new Set<number>(), names = new Set<string>(), ids = new Set<string>();
  const targets = input.targets.map((target: { username: string; routerId: string }) => {
    const match = target && typeof target.username === 'string' && target.username.length <= 160 && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username);
    if (!match || Number(match[1]) !== input.registrationId || !validId(Number(match[2])) || typeof target.routerId !== 'string' || target.routerId.length > 128 ||
        !/^\*[a-fA-F0-9]+$/.test(target.routerId) || /^\*0+$/.test(target.routerId) || devices.has(Number(match[2])) || names.has(target.username) || ids.has(target.routerId)) fail('ROUTER_IMPORT_WORKER_PLAN_INVALID');
    devices.add(Number(match[2])); names.add(target.username); ids.add(target.routerId);
    return Object.freeze({ username: target.username, routerId: target.routerId });
  }).sort((a: { username: string }, b: { username: string }) => a.username.localeCompare(b.username));
  if (JSON.stringify(targets.map((target: { username: string; routerId: string }) => [target.username, target.routerId])) !== JSON.stringify(input.targets.map((target: { username: string; routerId: string }) => [target.username, target.routerId])) || input.confirmationText !== 'Registrierung #' + input.registrationId + ' aus ' + targets.length + ' Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben und der ursprüngliche Zugangsbeginn bleiben unbekannt. Gültige Endzeit-Marker gp-expiry-v1 werden unverändert übernommen. Nur ohne Endzeit-Marker gelten 24 Stunden ab Importzeitpunkt mit anschliessender Ablaufbereinigung. Abgelaufene oder widersprüchliche Endzeitangaben brechen den Import ab. Freigeschaltete Routerkonten werden als aktive Zugänge übernommen; gesperrte bleiben gesperrt.') fail('ROUTER_IMPORT_WORKER_PLAN_INVALID');
  const plan: Plan = Object.freeze({ version: 1, actor: input.actor, registrationId: input.registrationId, targets: Object.freeze(targets), createdAt: input.createdAt, expiresAt: input.expiresAt, confirmationText: input.confirmationText, digest: input.digest });
  const digest = createHash('sha256').update(JSON.stringify([plan.version, plan.actor, plan.registrationId, plan.targets, plan.createdAt, plan.expiresAt, plan.confirmationText])).digest('hex');
  if (digest !== plan.digest) fail('ROUTER_IMPORT_WORKER_PLAN_INVALID');
  return Object.freeze({ approvalId: row.id, actor: row.actor_id, plan });
}

// No polling, connection acquisition or router IO on construction.
// runOnce processes at most one approval; true means processed, not import success.
// Uncertain execution is never replayed automatically. The executor independently
// locks the registration and pins the executing approval inside its transaction.
export function createRouterImportWorker(options: { pool: Pick<Pool, 'connect'>; execute: Executor; enabled?: boolean; onFailure?: (phase: FailurePhase) => void }) {
  if (!options || typeof options.pool?.connect !== 'function' || typeof options.execute !== 'function' || options.enabled !== undefined && typeof options.enabled !== 'boolean' || options.onFailure !== undefined && typeof options.onFailure !== 'function') fail('ROUTER_IMPORT_WORKER_CONFIGURATION_INVALID');
  let stopped = false, active: Promise<boolean> | null = null, controller: AbortController | null = null;
  function notify(phase: FailurePhase) { try { options.onFailure?.(phase); } catch { /* Never disclose raw exceptions. */ } }
  async function acquire(): Promise<PoolClient> {
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    const pending = options.pool.connect().then(client => { if (expired) { client.release(true); fail('ROUTER_IMPORT_WORKER_ACQUIRE_TIMEOUT'); } return client; });
    try { return await Promise.race([pending, new Promise<PoolClient>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('ROUTER_IMPORT_WORKER_ACQUIRE_TIMEOUT')); }, 5000); })]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  async function query(client: PoolClient, text: string, values: unknown[] = []) { return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number }); }
  async function db(text: string, values: unknown[] = []) {
    const client = await acquire(); let discard = true;
    try { const result = await query(client, text, values); discard = false; return result; } finally { client.release(discard); }
  }
  async function claim(fingerprint: string): Promise<{ job: Job | null; processed: boolean }> {
    const client = await acquire(); let discard = true;
    try {
      await query(client, 'BEGIN'); await query(client, "SET LOCAL lock_timeout='3s'"); await query(client, "SET LOCAL statement_timeout='12s'"); await query(client, "SET LOCAL idle_in_transaction_session_timeout='15s'");
      const candidates = await query(client, `SELECT a.id::text,a.actor_id,a.target_id,a.metadata_json FROM public.admin_audit_log a
        WHERE a.actor_type='authentik_user' AND a.action='router_import_confirmed' AND a.result='success' AND a.target_type='registration'
          AND a.metadata_json->>'schemaVersion'='1' AND a.metadata_json->>'state'='execution_pending'
          AND CASE WHEN jsonb_typeof(a.metadata_json->'plan'->'expiresAt')='number' THEN (a.metadata_json->'plan'->>'expiresAt')::numeric ELSE 0 END>extract(epoch FROM clock_timestamp())*1000
          AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log other WHERE other.id<>a.id AND other.target_type='registration' AND other.target_id=a.target_id
            AND other.action IN ('router_import_confirmed','router_maintenance_confirmed') AND other.metadata_json->>'state' IN ('executing','needs_review'))
        ORDER BY a.occurred_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`);
      const candidate = candidates.rows[0]; let job: Job | null = null, processed = false;
      if (candidate) {
        let parsed: Job | null = null;
        try { parsed = parse(candidate); } catch {
          await query(client, `UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','needs_review','errorCode','ROUTER_IMPORT_WORKER_PLAN_INVALID','completedAt',floor(extract(epoch FROM clock_timestamp())*1000)) WHERE id=$1::bigint AND action='router_import_confirmed' AND metadata_json->>'state'='execution_pending'`, [candidate.id]);
          processed = true;
        }
        if (parsed && !stopped) {
          const lock = await query(client, 'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [parsed.plan.registrationId]);
          if (lock.rows[0]?.locked === true) {
            const other = await query(client, `SELECT 1 FROM public.admin_audit_log WHERE id<>$1::bigint AND target_type='registration' AND target_id=$2::text
              AND action IN ('router_import_confirmed','router_maintenance_confirmed') AND metadata_json->>'state' IN ('executing','needs_review') LIMIT 1`, [parsed.approvalId, parsed.plan.registrationId]);
            if (!other.rows.length && !stopped) {
              const saved = await query(client, `UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','executing','claimFingerprint',$2::text,
                'leaseUntil',LEAST((metadata_json->'plan'->>'expiresAt')::numeric,floor(extract(epoch FROM clock_timestamp())*1000)+120000),'startedAt',floor(extract(epoch FROM clock_timestamp())*1000))
                WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3 AND action='router_import_confirmed' AND result='success'
                  AND metadata_json->>'state'='execution_pending' AND metadata_json->'plan'=$4::jsonb
                  AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`, [parsed.approvalId, fingerprint, parsed.actor, JSON.stringify(parsed.plan)]);
              if (saved.rows.length === 1) { job = parsed; processed = true; }
            }
          }
        }
      }
      await query(client, 'COMMIT'); discard = false; return { job, processed };
    } catch (error) { await query(client, 'ROLLBACK').catch(() => undefined); throw error; } finally { client.release(discard); }
  }
  async function run(): Promise<boolean> {
    const abort = new AbortController(); controller = abort;
    const fingerprint = createHash('sha256').update(randomUUID()).digest('hex');
    let swept = false, claimed: Awaited<ReturnType<typeof claim>>;
    try {
      const expired = await db(`WITH stale AS (SELECT id FROM public.admin_audit_log
        WHERE actor_type='authentik_user' AND action='router_import_confirmed' AND result='success' AND target_type='registration' AND metadata_json->>'schemaVersion'='1'
          AND ((metadata_json->>'state'='executing' AND CASE WHEN jsonb_typeof(metadata_json->'leaseUntil')='number' THEN (metadata_json->>'leaseUntil')::numeric ELSE 0 END<=extract(epoch FROM clock_timestamp())*1000)
          OR (metadata_json->>'state'='execution_pending' AND CASE WHEN jsonb_typeof(metadata_json->'plan'->'expiresAt')='number' THEN (metadata_json->'plan'->>'expiresAt')::numeric ELSE 0 END<=extract(epoch FROM clock_timestamp())*1000))
        ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED)
        UPDATE public.admin_audit_log a SET metadata_json=a.metadata_json||jsonb_build_object(
          'state',CASE WHEN a.metadata_json->>'state'='executing' THEN 'needs_review' ELSE 'expired' END,
          'errorCode','ROUTER_IMPORT_WORKER_INTERRUPTED_OR_EXPIRED','completedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        FROM stale WHERE a.id=stale.id RETURNING a.id`);
      swept = expired.rows.length > 0; if (stopped) return swept; claimed = await claim(fingerprint);
    } catch { notify('claim'); return swept; }
    const job = claimed.job; if (!job) return swept || claimed.processed;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(Math.max(1, Math.min(90000, job.plan.expiresAt - Date.now())))]);
    async function assertClaim() {
      signal.throwIfAborted(); if (stopped || job!.plan.expiresAt <= Date.now()) fail('ROUTER_IMPORT_WORKER_CLAIM_INVALID');
      const current = await db(`SELECT id FROM public.admin_audit_log WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3 AND target_type='registration'
        AND action='router_import_confirmed' AND result='success' AND metadata_json->>'state'='executing' AND metadata_json->>'claimFingerprint'=$2
        AND metadata_json->'plan'=$4::jsonb AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000`, [job!.approvalId, fingerprint, job!.actor, JSON.stringify(job!.plan)]);
      signal.throwIfAborted(); if (current.rows.length !== 1) fail('ROUTER_IMPORT_WORKER_CLAIM_INVALID');
    }
    let status: 'succeeded' | 'needs_review' = 'needs_review';
    let summary: { confirmedAffectedDevices: number | null; routerChanged: boolean | null; databaseChanged: boolean | null } = { confirmedAffectedDevices: null, routerChanged: null, databaseChanged: null };
    try {
      await assertClaim();
      const context: RouterImportContext = Object.freeze({ approvalId: job.approvalId, actor: job.actor, registrationId: job.plan.registrationId, digest: job.plan.digest, targets: job.plan.targets, signal });
      const receipt = await options.execute(context); await assertClaim();
      const expected = job.plan.targets.map(target => Number(target.username.split('-')[2])).sort((a,b) => a-b);
      if (!receipt || receipt.registrationId !== job.plan.registrationId || receipt.databaseChanged !== true || receipt.routerChanged !== false ||
          !Array.isArray(receipt.deviceIds) || receipt.deviceIds.length !== expected.length || !receipt.deviceIds.every(validId) ||
          JSON.stringify([...receipt.deviceIds].sort((a,b) => a-b)) !== JSON.stringify(expected)) fail('ROUTER_IMPORT_WORKER_RESULT_INVALID');
      status = 'succeeded'; summary = { confirmedAffectedDevices: receipt.deviceIds.length, routerChanged: false, databaseChanged: true };
    } catch { notify('execute'); }
    try {
      const saved = await db(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state',$5::text,'result',$6::jsonb,'errorCode',$7::text,'completedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$3 AND action='router_import_confirmed' AND result='success' AND target_type='registration'
          AND metadata_json->>'state'='executing' AND metadata_json->>'claimFingerprint'=$2 AND metadata_json->'plan'=$4::jsonb
          AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`,
        [job.approvalId, fingerprint, job.actor, JSON.stringify(job.plan), status, JSON.stringify(summary), status === 'succeeded' ? null : 'ROUTER_IMPORT_EXECUTION_UNCONFIRMED']);
      if (saved.rows.length !== 1) notify('finalize');
    } catch { notify('finalize'); }
    return true;
  }
  return Object.freeze({
    runOnce(): Promise<boolean> {
      if (stopped || options.enabled !== true) return Promise.resolve(false);
      if (!active) active = run().finally(() => { active = null; controller = null; }); return active;
    },
    async stop(): Promise<void> { stopped = true; controller?.abort(new Error('ROUTER_IMPORT_WORKER_STOPPED')); if (active) await active; }
  });
}

// Explicit composition with the existing read-only account adapter and guarded DB executor.
// This factory does not register the worker in the application poller or enable it.
export function createConfiguredPortalRouterImport(options: {
  pool: Pick<Pool, 'connect'>; mikrotik: MikroTikClientConfig;
  encrypt: Parameters<ReturnType<typeof createRouterMaintenanceTransport>['readImportAccount']>[2];
  transportOptions?: Parameters<typeof createRouterMaintenanceTransport>[1];
  enabled?: boolean; onFailure?: (phase: FailurePhase) => void;
}) {
  if (!options || typeof options.encrypt !== 'function') fail('ROUTER_IMPORT_WORKER_CONFIGURATION_INVALID');
  const transport = createRouterMaintenanceTransport(options.mikrotik, options.transportOptions);
  const executor = createRouterImportDatabase({ pool: options.pool, snapshot: transport.snapshot, readAccount: (username, signal) => transport.readImportAccount(username, signal, options.encrypt) });
  return createRouterImportWorker({ pool: options.pool, enabled: options.enabled, onFailure: options.onFailure, execute: context => executor.execute(context) });
}
