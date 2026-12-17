import { randomUUID } from 'node:crypto';
import type { Pool, QueryConfig, QueryResultRow } from 'pg';

type Warning = 'HTTP_UNENCRYPTED' | 'TLS_INSECURE';
type Phase = 'claim' | 'observe' | 'persist';
const errors = new Set(['DATABASE_UNAVAILABLE','DATABASE_INVENTORY_INVALID','ROUTER_UNAVAILABLE',
  'ROUTER_SNAPSHOT_INVALID','DATABASE_CHANGED_DURING_CHECK','COMPARISON_FAILED','RESULT_TOO_LARGE','WORKER_TIMEOUT']);
const successStates = new Set(['aligned','differences','in_progress','needs_review']);

// Only this dedicated queue is writable here. No guest-access/revocation table is modified.
// Caller owns the bounded-acquisition pool and supplies a read-only observer returning a public DTO.
// Construction performs no IO; start/runOnce are explicit. Cached results never authorize cleanup.
export function createRouterReconciliationWorker(options: {
  pool: Pick<Pool, 'query'>;
  observe: (signal: AbortSignal) => Promise<{ result: Record<string, unknown>; transportWarning?: Warning | null }>;
  timeoutMs?: number;
  onFailure?: (phase: Phase) => void;
}) {
  const timeoutMs = options.timeoutMs ?? 120000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new Error('ROUTER_WORKER_TIMEOUT_INVALID');
  }
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<boolean> | undefined;
  function log(event: string, level: number, fields: Record<string, unknown>): void {
    try {
      console.log(JSON.stringify({ level, time: Date.now(), event, component: 'guest_reconciliation', ...fields }));
    } catch { /* Diagnostics must never affect queue processing. */ }
  }
  function notify(phase: Phase): void {
    try { options.onFailure?.(phase); } catch { /* Never expose raw dependency errors. */ }
  }
  async function query<Row extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []) {
    const command: QueryConfig & { query_timeout: number } = { text, values, query_timeout: 12000 };
    return options.pool.query<Row>(command);
  }
  async function run(): Promise<boolean> {
    let phase: Phase = 'claim';
    const startedAt = Date.now();
    let jobId: string | null = null;
    try {
      const retired = await query(`UPDATE public.router_reconciliation_jobs
        SET status='failed',error_code='WORKER_TIMEOUT',completed_at=clock_timestamp(),
          claim_token=NULL,lease_until=NULL,result_json=NULL
        WHERE status='running' AND lease_until<=clock_timestamp() AND attempt_count>=10 RETURNING id`);
      if (retired.rows.length) log('router_reconciliation_jobs_retired', 40,
        { phase: 'claim', outcome: 'failed', errorCode: 'WORKER_TIMEOUT', affectedJobs: retired.rows.length });
      if (stopped) return false;
      const token = randomUUID();
      const claim = await query<{ id: string }>(`UPDATE public.router_reconciliation_jobs
        SET status='running',attempt_count=attempt_count+1,claim_token=$1,
          started_at=COALESCE(started_at,clock_timestamp()),
          lease_until=clock_timestamp()+interval '3 minutes',completed_at=NULL,
          error_code=NULL,result_json=NULL,transport_warning=NULL
        WHERE id=(SELECT id FROM public.router_reconciliation_jobs
          WHERE (status='pending' OR (status='running' AND lease_until<=clock_timestamp()))
            AND attempt_count<10
          ORDER BY requested_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id`, [token]);
      const job = claim.rows[0];
      if (!job) return false;
      jobId = job.id;
      log('router_reconciliation_job_started', 30, { jobId, phase: 'observe', outcome: 'started' });
      phase = 'observe';
      let errorCode: string | null = null;
      let resultJson: string | null = null;
      let warning: Warning | null = null;
      const controller = new AbortController();
      let deadline: NodeJS.Timeout | undefined;
      try {
        const observation = await Promise.race([
          Promise.resolve().then(() => options.observe(controller.signal)),
          new Promise<never>((_resolve, reject) => {
            deadline = setTimeout(() => {
              controller.abort();
              reject(new Error('WORKER_TIMEOUT'));
            }, timeoutMs);
          })
        ]);
        if (controller.signal.aborted) throw new Error('WORKER_TIMEOUT');
        if (!observation || !observation.result || typeof observation.result !== 'object' ||
            Array.isArray(observation.result) || typeof observation.result.state !== 'string' ||
            !successStates.has(observation.result.state)) {
          throw new Error('COMPARISON_FAILED');
        }
        warning = observation.transportWarning ?? null;
        if (warning !== null && warning !== 'HTTP_UNENCRYPTED' && warning !== 'TLS_INSECURE') {
          throw new Error('COMPARISON_FAILED');
        }
        resultJson = JSON.stringify(observation.result);
        if (Buffer.byteLength(resultJson, 'utf8') > 16777216) throw new Error('RESULT_TOO_LARGE');
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        errorCode = errors.has(message) ? message : 'COMPARISON_FAILED';
        resultJson = null;
        warning = null;
        log('router_reconciliation_observation_failed', 40, { jobId, phase: 'observe', outcome: 'unconfirmed', errorCode, durationMs: Date.now()-startedAt });
        notify('observe');
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
        controller.abort();
      }
      phase = 'persist';
      // Both the token and the unexpired lease fence out late results from replaced workers.
      // jsonb formatting may enlarge the payload; enforce the DB's actual byte limit too.
      const finished = await query<{ id: string; status: string; error_code: string | null; comparison_state: string | null }>(`UPDATE public.router_reconciliation_jobs
        SET status=CASE WHEN $3::text IS NOT NULL OR octet_length($4::jsonb::text)>16777216
              THEN 'failed' ELSE 'succeeded' END,
          error_code=COALESCE($3::text,CASE WHEN octet_length($4::jsonb::text)>16777216 THEN 'RESULT_TOO_LARGE' END),
          result_json=CASE WHEN $3::text IS NULL AND octet_length($4::jsonb::text)<=16777216 THEN $4::jsonb ELSE NULL END,
          transport_warning=$5,completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL
        WHERE id=$1 AND status='running' AND claim_token=$2 AND lease_until>clock_timestamp()
        RETURNING id,status,error_code,result_json->>'state' AS comparison_state`, [job.id, token, errorCode, resultJson, warning]);
      const saved = finished.rows[0];
      if (finished.rows.length === 1 && saved && ['succeeded','failed'].includes(saved.status)) {
        log('router_reconciliation_job_completed', saved.status === 'succeeded' ? 30 : 40,
          { jobId, phase: 'persist', outcome: saved.status,
            comparisonState: typeof saved.comparison_state === 'string' && successStates.has(saved.comparison_state) ? saved.comparison_state : null,
            errorCode: typeof saved.error_code === 'string' && errors.has(saved.error_code) ? saved.error_code : null,
            transportWarning: warning, durationMs: Date.now()-startedAt });
      } else {
        log('router_reconciliation_completion_unconfirmed', 40,
          { jobId, phase: 'persist', outcome: 'unconfirmed', durationMs: Date.now()-startedAt });
      }
      return finished.rows.length === 1;
    } catch {
      log('router_reconciliation_worker_failed', 50,
        { jobId, phase, outcome: 'unconfirmed', durationMs: Date.now()-startedAt });
      notify(phase);
      return false;
    }
  }
  function runOnce(): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    if (!active) active = run().finally(() => { active = undefined; });
    return active;
  }
  return Object.freeze({
    runOnce,
    start(): void {
      if (stopped || timer) return;
      timer = setInterval(() => { void runOnce(); }, 5000);
      timer.unref();
      void runOnce();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (active) await active;
    }
  });
}
