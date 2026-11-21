import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import type { RouterReconciliationStatus } from './admin-prod-src-router-reconciliation-service.js';
import { readAdminMikrotikSettings, adminMikrotikWarning } from './admin-prod-src-mikrotik-settings.js';
import { createRouterReadClient } from './admin-prod-src-router-read-client.js';
import { createRouterLiveReader } from './admin-prod-src-router-live-reader.js';
import { createRouterReconciliationService } from './admin-prod-src-router-reconciliation-service.js';
import { t } from "./admin-prod-src-i18n.js";

export type LiveRouterReconciliation = Readonly<{
  service: ReturnType<typeof createRouterReconciliationService>;
  warning: string | null;
}>;

// Caller supplies the existing, already boundary-validated admin pool; ownership stays with caller.
// Import performs no IO. Explicit construction reads router ENV and, if configured, the CA file.
// Construction never connects to the database/router or starts the service/timer.
// No router credentials or raw dependency errors are exposed by this factory.
export function createLiveRouterReconciliation(options: {
  pool: Pick<Pool, 'connect'>;
  env?: NodeJS.ProcessEnv;
  allowLoopbackTestTransport?: boolean;
  onFailure?: (phase: 'database' | 'router' | 'comparison') => void;
}): LiveRouterReconciliation | null {
  const settings = readAdminMikrotikSettings(options.env ?? process.env);
  if (settings === null) return null;
  const database = createRouterReadClient(options.pool);
  const router = createRouterLiveReader(settings, {
    allowLoopbackTestTransport: options.allowLoopbackTestTransport === true
  });
  const notifyFailure = options.onFailure;
  const service = createRouterReconciliationService({
    database,
    router,
    onFailure: (_error, phase) => { notifyFailure?.(phase); }
  });
  return Object.freeze({ service, warning: settings.ssl ? adminMikrotikWarning(settings) : null });
}

// Queue adapter only: SELECT/INSERT on the observational jobs table, no router IO or timers.
// The caller owns a boundary-validated pool with bounded connection acquisition.
export function createQueuedRouterReconciliation(options: {
  pool: Pick<Pool, 'query'>;
  now?: () => number;
  onFailure?: (phase: 'database') => void;
}) {
  const now = options.now ?? Date.now;
  let warning: string | null = null;
  const states = new Set(['aligned', 'differences', 'in_progress', 'needs_review']);
  const reasons: Record<string, NonNullable<RouterReconciliationStatus['reason']>> = {
    DATABASE_UNAVAILABLE: 'database_unavailable', DATABASE_INVENTORY_INVALID: 'database_inventory_invalid',
    ROUTER_UNAVAILABLE: 'router_unavailable', ROUTER_SNAPSHOT_INVALID: 'router_snapshot_invalid',
    DATABASE_CHANGED_DURING_CHECK: 'database_changed_during_check', COMPARISON_FAILED: 'comparison_failed',
    RESULT_TOO_LARGE: 'comparison_failed', WORKER_TIMEOUT: 'comparison_failed'
  };
  const unknown = (reason: RouterReconciliationStatus['reason']): RouterReconciliationStatus => ({
    state: 'unknown', reason, checkedAt: null, lastSuccessfulAt: null,
    checking: false, report: null, observations: null
  });
  const query = (text: string, values: unknown[] = []) => options.pool.query(
    { text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  function failed(): void {
    try { options.onFailure?.('database'); } catch { /* Diagnostics must not change the outcome. */ }
  }
  async function getStatus(): Promise<RouterReconciliationStatus> {
    warning = null;
    try {
      const { rows } = await query(`SELECT status,error_code,transport_warning,result_json,
        (extract(epoch FROM requested_at)*1000)::double precision AS requested_ms,
        (SELECT (extract(epoch FROM max(completed_at))*1000)::double precision
          FROM public.router_reconciliation_jobs WHERE status='succeeded') AS successful_ms
        FROM public.router_reconciliation_jobs
        ORDER BY (status IN ('pending','running')) DESC,requested_at DESC,id DESC LIMIT 1`);
      const job = rows[0];
      if (!job) return unknown('not_checked');
      const base = { ...unknown('not_checked'), checkedAt: job.requested_ms,
        lastSuccessfulAt: job.successful_ms ?? null };
      if (job.status === 'pending' || job.status === 'running') return { ...base, checking: true };
      if (job.status === 'failed') return { ...base, reason: reasons[job.error_code] ?? 'comparison_failed' };
      const result = job.result_json;
      if (job.status !== 'succeeded' || !result || typeof result !== 'object' ||
          !states.has(result.state) || !Number.isSafeInteger(result.checkedAt) || result.checkedAt < 0 ||
          !result.report || !Array.isArray(result.report.rows) || !Array.isArray(result.report.orphans) ||
          !Array.isArray(result.observations)) return { ...base, reason: 'comparison_failed' };
      if (now() - result.checkedAt > 300000) return { ...base, state: 'stale', reason: 'stale_result' };
      warning = job.transport_warning === 'TLS_INSECURE' ? t("msg.router_tls_certificate_verification_disabled") : null;
      return { state: result.state, reason: null, checkedAt: result.checkedAt,
        lastSuccessfulAt: job.successful_ms ?? result.checkedAt, checking: false,
        report: structuredClone(result.report), observations: structuredClone(result.observations) };
    } catch {
      failed();
      return unknown('database_unavailable');
    }
  }
  async function refresh(requestedBy: string): Promise<RouterReconciliationStatus> {
    if (typeof requestedBy !== 'string' || !requestedBy.trim() || requestedBy.length > 256) {
      throw new Error('RECONCILIATION_ACTOR_INVALID');
    }
    try {
      await query(`INSERT INTO public.router_reconciliation_jobs(id,requested_by)
        VALUES($1,$2) ON CONFLICT DO NOTHING`, [randomUUID(), requestedBy]);
    } catch {
      failed();
      throw new Error('RECONCILIATION_QUEUE_UNAVAILABLE');
    }
    return getStatus();
  }
  return Object.freeze({ service: Object.freeze({ getStatus, refresh, async stop(): Promise<void> {} }),
    get warning() { return warning; } });
}
export type QueuedRouterReconciliation = ReturnType<typeof createQueuedRouterReconciliation>;
