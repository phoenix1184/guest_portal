import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryConfig, QueryResultRow } from 'pg';
import { MikroTikClient, type MikroTikClientConfig } from './prod-src-lib-mikrotik-client.js';
import type { RouterEntry, RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { createRouterOrphanCleanup } from './prod-src-lib-router-orphan-cleanup.js';
import { readMikrotikTlsConfig } from './prod-src-lib-mikrotik-tls-config.js';
import { createMikrotikFetch, type MikroTikFetch } from './prod-src-lib-mikrotik-tls-transport.js';
import { createRouterReadClient } from './prod-src-lib-router-read-client.js';
import { createRouterReconciliationSnapshot } from './prod-src-lib-router-reconciliation-snapshot.js';
import { createRouterReconciliationObserver } from './prod-src-lib-router-reconciliation-observer.js';
import { createRouterReconciliationWorker } from './prod-src-lib-router-reconciliation-worker.js';
import { createRouterMaintenanceTransport } from './prod-src-lib-router-maintenance-transport.js';

// Caller supplies its existing boundary-validated pool and portal router configuration.
// No new pool, credentials, polling timer or network call is created here.
// Explicit construction validates the existing TLS configuration/CA file.
export function createPortalRouterReconciliation(options: {
  pool: Pick<Pool, 'connect'>;
  mikrotik: MikroTikClientConfig;
  snapshotOptions?: Parameters<typeof createRouterReconciliationSnapshot>[1];
  onFailure?: Parameters<typeof createRouterReconciliationWorker>[0]['onFailure'];
}) {
  const pool = options.pool;
  async function acquire(): Promise<PoolClient> {
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const connection = pool.connect().then(client => {
      if (expired) {
        client.release(true);
        throw new Error('ROUTER_QUEUE_ACQUIRE_TIMEOUT');
      }
      return client;
    });
    try {
      return await Promise.race([
        connection,
        new Promise<PoolClient>((_resolve, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error('ROUTER_QUEUE_ACQUIRE_TIMEOUT'));
          }, 5000);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  // Private restricted PG facade used only by the queue processor's fixed SQL.
  // It supports its single QueryConfig form, not general Pool.query overloads.
  async function query<Row extends QueryResultRow = QueryResultRow>(command: QueryConfig) {
    if (!command || typeof command !== 'object' || typeof command.text !== 'string' ||
        !command.text.startsWith('UPDATE public.router_reconciliation_jobs\n')) {
      throw new Error('ROUTER_QUEUE_QUERY_INVALID');
    }
    const client = await acquire();
    let discard = true;
    try {
      const bounded: QueryConfig & { query_timeout: number } = {
        text: command.text, values: command.values, query_timeout: 12000
      };
      const result = await client.query<Row>(bounded);
      discard = false;
      return result;
    } finally {
      client.release(discard);
    }
  }
  const router = createRouterReconciliationSnapshot(options.mikrotik, options.snapshotOptions);
  const database = createRouterReadClient(pool);
  const observe = createRouterReconciliationObserver({
    database, snapshot: router.snapshot, transportWarning: router.transportWarning
  });
  const processor = createRouterReconciliationWorker({
    pool: { query: query as Pool['query'] }, observe, onFailure: options.onFailure
  });
  const maintenanceTransport = createRouterMaintenanceTransport(options.mikrotik, options.snapshotOptions);
  async function cleanupQuery<Row extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []) {
    const client = await acquire();
    let discard = true;
    try {
      const command: QueryConfig & { query_timeout: number } = { text, values, query_timeout: 12000 };
      const result = await client.query<Row>(command);
      discard = false; return result;
    } finally { client.release(discard); }
  }
  const baseUrl = new URL(options.mikrotik.baseUrl).toString().replace(/\/+$/, '');
  const tls = readMikrotikTlsConfig(baseUrl);
  const routerFetch = createMikrotikFetch(baseUrl, tls, options.snapshotOptions?.fetcher ?? fetch);
  const resources = { users: '/ip/hotspot/user', sessions: '/ip/hotspot/active', cookies: '/ip/hotspot/cookie' };
  const reads = new Map(Object.entries(resources).map(([kind, resource]) => [baseUrl + resource + '/print',
    JSON.stringify({ '.proplist': ['.id', kind === 'users' ? 'name' : 'user'] })]));
  async function remove(kind: keyof RouterSnapshot, expected: RouterEntry, signal: AbortSignal): Promise<void> {
    if (!Object.hasOwn(resources, kind) || !/^\*[a-fA-F0-9]+$/.test(expected.id) || /^\*0+$/.test(expected.id)) {
      throw new Error('CLEANUP_TARGET_INVALID');
    }
    const removalUrl = baseUrl + resources[kind] + '/remove';
    const removalBody = JSON.stringify({ '.id': expected.id });
    const fetcher: MikroTikFetch = async (input, init = {}) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init.method !== 'POST' || typeof init.body !== 'string' ||
          (reads.get(target) !== init.body && !(target === removalUrl && init.body === removalBody))) {
        throw new Error('CLEANUP_ROUTER_REQUEST_NOT_ALLOWED');
      }
      signal.throwIfAborted();
      const signals = [signal, AbortSignal.timeout(options.mikrotik.timeoutMs ?? 15000)];
      if (init.signal) signals.push(init.signal);
      return routerFetch(target, { ...init, signal: AbortSignal.any(signals), redirect: 'error' });
    };
    const client = new MikroTikClient({ ...options.mikrotik, baseUrl }, fetcher, {
      allowTestTransport: options.snapshotOptions?.allowTestTransport === true
    });
    await client.guestRevocationTransport().remove(kind, expected);
    signal.throwIfAborted();
  }
  type CleanupPlan = Parameters<ReturnType<typeof createRouterOrphanCleanup>['execute']>[0]['plan'];
  type CleanupJob = QueryResultRow & {
    id: string; status: 'preview_running' | 'executing'; requested_by: string;
    target_username: string; plan_json: CleanupPlan | null; confirmed_digest: string | null;
  };
  async function processCleanup(): Promise<boolean> {
    await cleanupQuery(`UPDATE public.router_cleanup_jobs SET
      status=CASE WHEN status='executing' THEN 'needs_review' WHEN status='preview_running' THEN 'failed' ELSE 'expired' END,
      error_code=CASE WHEN status IN ('executing','preview_running') THEN 'WORKER_INTERRUPTED' ELSE 'PLAN_EXPIRED' END,
      completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL
      WHERE (status IN ('preview_running','executing') AND lease_until<=clock_timestamp())
        OR (status IN ('awaiting_confirmation','execution_pending') AND plan_expires_at<=clock_timestamp())
        OR (status='preview_pending' AND requested_at<clock_timestamp()-interval '5 minutes')`);
    if (stopped) return false;
    const token = randomUUID();
    const claimed = await cleanupQuery<CleanupJob>(`UPDATE public.router_cleanup_jobs SET
      status=CASE WHEN status='preview_pending' THEN 'preview_running' ELSE 'executing' END,
      claim_token=$1,lease_until=clock_timestamp()+interval '2 minutes'
      WHERE id=(SELECT id FROM public.router_cleanup_jobs
        WHERE status='preview_pending' OR (status='execution_pending' AND plan_expires_at>clock_timestamp())
        ORDER BY CASE WHEN status='execution_pending' THEN 0 ELSE 1 END,requested_at,id
        LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id,status,requested_by,target_username,plan_json,confirmed_digest`, [token]);
    const job = claimed.rows[0];
    if (!job) return false;
    async function audit(phase: string, removed = 0, digest: string | null = null): Promise<void> {
      const saved = await cleanupQuery(`INSERT INTO public.admin_audit_log
        (actor_type,actor_id,action,target_type,target_id,result,metadata_json)
        SELECT 'authentik_user',$3,$4,'router_account',$5,$6,$7::jsonb
        WHERE EXISTS(SELECT 1 FROM public.router_cleanup_jobs WHERE id=$1 AND claim_token=$2
          AND status IN ('preview_running','executing') AND lease_until>clock_timestamp()) RETURNING id`,
        [job.id, token, job.requested_by, 'router_cleanup_' + phase, job.target_username,
          phase === 'needs_review' ? 'error' : 'success', JSON.stringify({ jobId: job.id, removed, digest })]);
      if (saved.rows.length !== 1) throw new Error('CLEANUP_AUDIT_UNCONFIRMED');
    }
    const cleanup = createRouterOrphanCleanup({
      pool: { connect: acquire } as Pick<Pool, 'connect'>,
      transport: {
        snapshot: router.snapshot,
        remove: (kind, entry, signal) => maintenanceTransport.remove(kind, entry, signal, async () => {
          const claim = await cleanupQuery(
            `SELECT id FROM public.router_cleanup_jobs WHERE id=$1 AND claim_token=$2
              AND requested_by=$3 AND confirmed_digest=$4
              AND status='executing' AND lease_until>clock_timestamp()`,
            [job.id, token, job.requested_by, job.confirmed_digest]
          );
          if (claim.rows.length !== 1) throw new Error('CLEANUP_WORKER_CLAIM_INVALID');
        })
      },
      audit: event => audit(event.phase, event.removed, event.digest)
    });
    let phase = job.status === 'preview_running' ? 'preview' : 'execution';
    const startedAt = Date.now();
    function log(event: string, outcome: string, level: number): void {
      try {
        console.log(JSON.stringify({ level, time: Date.now(), event, component: 'guest_maintenance',
          action: 'delete_router', jobId: job.id, phase, outcome, durationMs: Date.now()-startedAt }));
      } catch { /* Logging must never change the persisted outcome. */ }
    }
    log('router_cleanup_job_started', 'started', 30);
    try {
      if (job.status === 'preview_running') {
        const plan = await cleanup.preview(job.requested_by, job.target_username);
        phase = 'preview_audit';
        await audit('preview_prepared', 0, plan.digest);
        phase = 'preview_store';
        const saved = await cleanupQuery(`UPDATE public.router_cleanup_jobs SET
          status='awaiting_confirmation',plan_json=$3::jsonb,plan_digest=$4,
          plan_expires_at=to_timestamp(($3::jsonb->>'createdAt')::double precision/1000)+interval '2 minutes',
          claim_token=NULL,lease_until=NULL
          WHERE id=$1 AND status='preview_running' AND claim_token=$2 AND lease_until>clock_timestamp()
          RETURNING id`, [job.id, token, JSON.stringify(plan), plan.digest]);
        log(saved.rows.length === 1 ? 'router_cleanup_preview_prepared' : 'router_cleanup_completion_unconfirmed',
          saved.rows.length === 1 ? 'awaiting_confirmation' : 'unconfirmed', saved.rows.length === 1 ? 30 : 40);
        return saved.rows.length === 1;
      }
      if (!job.plan_json || !job.confirmed_digest) throw new Error('CLEANUP_CONFIRMATION_INVALID');
      const result = await cleanup.execute({ plan: job.plan_json, actor: job.requested_by,
        confirmedUsername: job.target_username, confirmedDigest: job.confirmed_digest });
      phase = 'execution_store';
      const saved = await cleanupQuery(`UPDATE public.router_cleanup_jobs SET
        status=$3,result_json=$4::jsonb,error_code=$5,completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL
        WHERE id=$1 AND status='executing' AND claim_token=$2 AND lease_until>clock_timestamp() RETURNING id`,
        [job.id, token, result.status, JSON.stringify(result), result.status === 'succeeded' ? null : 'EXECUTION_UNCONFIRMED']);
      log(saved.rows.length === 1 ? 'router_cleanup_job_completed' : 'router_cleanup_completion_unconfirmed',
        saved.rows.length === 1 ? result.status : 'unconfirmed', saved.rows.length === 1 && result.status === 'succeeded' ? 30 : 40);
      return saved.rows.length === 1;
    } catch (error) {
      let reason = 'UNCLASSIFIED';
      let databaseCode: string | null = null;
      try {
        const messages = new Set(['CLEANUP_TARGET_INVALID','CLEANUP_ACTOR_INVALID','CLEANUP_DATABASE_INVALID',
          'CLEANUP_DATABASE_REFERENCE_ACTIVE','CLEANUP_DATABASE_REFERENCE_CONFLICT','CLEANUP_OWNER_NOT_REVOKED',
          'CLEANUP_OPERATION_IN_PROGRESS','CLEANUP_ROUTER_IDENTITY_CONFLICT','CLEANUP_TARGET_TOO_LARGE',
          'CLEANUP_TARGET_ABSENT','CLEANUP_AUDIT_UNCONFIRMED','CLEANUP_CONFIRMATION_INVALID',
          'ROUTER_REFERENCE_INVENTORY_INVALID','ROUTER_REFERENCE_INVENTORY_UNAVAILABLE',
          'ROUTER_UNAVAILABLE','WORKER_TIMEOUT','ROUTER_QUEUE_ACQUIRE_TIMEOUT']);
        const databaseCodes = new Set(['42P01','42703','42501','23514','23505','22P02','55P03','57014',
          '42P18','42804','42601','25P02','08006','ECONNREFUSED','ETIMEDOUT']);
        const seen = new Set<unknown>();
        let current: unknown = error;
        for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth++) {
          seen.add(current);
          const message: unknown = Object.getOwnPropertyDescriptor(current, 'message')?.value;
          const code: unknown = Object.getOwnPropertyDescriptor(current, 'code')?.value;
          if (reason === 'UNCLASSIFIED' && typeof message === 'string' && messages.has(message)) reason = message;
          if (databaseCode === null && typeof code === 'string' && databaseCodes.has(code)) databaseCode = code;
          current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
        }
        if (reason === 'UNCLASSIFIED' && databaseCode !== null) reason = 'DATABASE_' + databaseCode;
      } catch { /* Only fixed diagnostic categories may leave this block. */ }
      try {
        console.error(JSON.stringify({ level: 50, time: Date.now(), event: 'router_cleanup_job_failed',
          component: 'guest_maintenance', jobId: job.id, phase, reason, databaseCode, outcome: 'failed' }));
      } catch { /* Logging must not change the persisted outcome. */ }
      const saved = await cleanupQuery(`UPDATE public.router_cleanup_jobs SET
        status=CASE WHEN status='executing' THEN 'needs_review' ELSE 'failed' END,
        error_code=CASE WHEN status='executing' THEN 'EXECUTION_UNCONFIRMED' ELSE 'PREVIEW_FAILED' END,
        result_json=$3::jsonb,completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL
        WHERE id=$1 AND status IN ('preview_running','executing') AND claim_token=$2
          AND lease_until>clock_timestamp() RETURNING id`, [job.id, token, JSON.stringify({ phase, reason, databaseCode })]);
      log(saved.rows.length === 1 ? 'router_cleanup_failure_recorded' : 'router_cleanup_completion_unconfirmed',
        saved.rows.length === 1 ? (job.status === 'executing' ? 'needs_review' : 'failed') : 'unconfirmed', 40);
      return saved.rows.length === 1;
    }
  }
  let stopped = false;
  let active: Promise<boolean> | undefined;
  async function tick(): Promise<boolean> {
    try { if (await processCleanup()) return true; }
    catch { try { options.onFailure?.('claim'); } catch { /* Sanitized diagnostics only. */ } }
    return stopped ? false : processor.runOnce();
  }
  // The existing guest-access worker remains the only poller. No automatic execution retry.
  return Object.freeze({
    runOnce(): Promise<boolean> {
      if (stopped) return Promise.resolve(false);
      if (!active) active = tick().finally(() => { active = undefined; });
      return active;
    },
    async stop(): Promise<void> {
      stopped = true;
      if (active) await active;
      await processor.stop();
    }
  });
}
