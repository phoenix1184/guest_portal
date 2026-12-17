import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { type MessageKey, t } from "./admin-prod-src-i18n.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { getRequestActor } from './admin-prod-src-actor.js';
import { registerAdminAuthGuard } from './admin-prod-src-auth-guard.js';
import { createRouterMaintenanceStore } from './admin-prod-src-router-maintenance-store.js';
import type { MaintenanceAction } from './admin-prod-src-router-maintenance-plan.js';
import { superadminRecoveryActions } from './admin-prod-src-superadmin-action-policy.js';
import { loadMaintenanceRouterEvidence } from './admin-prod-src-router-maintenance-state.js';

type Store = ReturnType<typeof createRouterMaintenanceStore>;
type Job = Awaited<ReturnType<Store['get']>>;
type Batch = Awaited<ReturnType<Store['getBatch']>>;
const actionNames: MaintenanceAction[] = ['adopt_router','restore_router','delete_database'];
function fields(value: unknown, allowed: string[], required: string[] = allowed): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.keys(record).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(record,key)) ? null : record;
}
function recordId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
function requestId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}
function registrationId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}
function headerCount(request: FastifyRequest, name: string): number {
  return request.raw.rawHeaders.filter((value,index) => index % 2 === 0 && value.toLowerCase() === name).length;
}
const failures = new Map<string, readonly [number, MessageKey]>([
  ['MAINTENANCE_ACTOR_INVALID',[403,"msg.authenticated_administration_required"]],
  ['MAINTENANCE_SELECTION_INVALID',[400,"msg.valid_action_unique_target_selection_required"]],
  ['MAINTENANCE_REGISTRATION_INVALID',[400,"msg.valid_registration_id_required"]],
  ['MAINTENANCE_CONFIRMATION_INVALID',[400,"msg.exact_confirmation_displayed_plan_required"]],
  ['MAINTENANCE_REGISTRATION_NOT_FOUND',[404,"msg.registration_no_longer_exists_reconcile_again"]],
  ['MAINTENANCE_PREVIEW_NOT_FOUND',[404,"msg.no_matching_own_preview_job_found"]],
  ['MAINTENANCE_OPERATION_IN_PROGRESS',[409,"msg.pending_job_one_requiring_review_blocks"]],
  ['MAINTENANCE_REQUEST_IN_PROGRESS',[409,"msg.request_already_being_processed_load_status"]],
  ['MAINTENANCE_REQUEST_REUSED',[409,"msg.request_key_already_belongs_different_selection"]],
  ['MAINTENANCE_PLAN_CHANGED',[409,"msg.state_preview_changed_expired_reconcile_again"]],
  ['MAINTENANCE_PREVIEW_NOT_CONFIRMABLE',[409,"msg.preview_job_can_no_longer_confirmed"]],
  ['MAINTENANCE_ALREADY_CONFIRMED',[409,"msg.confirmed_job_cannot_cancelled_way"]],
  ['MAINTENANCE_ACCESS_NOT_ACTIVE',[409,"msg.expired_locked_accesses_not_released_again"]],
  ['MAINTENANCE_CREDENTIALS_UNAVAILABLE',[409,"msg.stored_credentials_profile_missing_restore"]],
  ['MAINTENANCE_IDENTITY_CONFLICT',[409,"msg.assignment_contradictory_protected_check_it_first"]],
  ['MAINTENANCE_DEVICE_INVALID',[409,"msg.device_inventory_not_confirmed_unambiguously_check"]],
  ['MAINTENANCE_ROUTER_ACCOUNT_NOT_UNIQUE',[409,"msg.no_unambiguously_assigned_router_account_found"]],
  ['MAINTENANCE_DYNAMIC_STATE_REQUIRES_REVIEW',[409,"msg.sessions_cookies_without_router_account_must"]],
  ['MAINTENANCE_NOTHING_TO_DO',[409,"msg.in_state_read_no_change_needed"]],
  ['MAINTENANCE_EVIDENCE_INVALID',[409,"msg.complete_successful_router_reconciliation_at_most"]],
  ['MAINTENANCE_TARGET_TOO_LARGE',[409,"msg.selection_exceeds_limited_scope_action"]],
  ['FORCE_RELEASE_SELECTION_INVALID',[400,"msg.1_25_unique_registrations_valid_release"]],
  ['FORCE_RELEASE_CONFIRMATION_INVALID',[400,"msg.exact_confirmation_displayed_forced_release_required"]],
  ['FORCE_RELEASE_DISABLED',[503,"msg.forced_release_has_not_been_unlocked"]],
  ['FORCE_RELEASE_PREVIEW_NOT_FOUND',[404,"msg.no_own_release_preview_found"]],
  ['FORCE_RELEASE_NO_MAINTENANCE_BLOCKERS',[409,"msg.no_confirmed_maintenance_jobs_found_release"]],
  ['FORCE_RELEASE_PREVIEW_EXPIRED',[409,"msg.release_preview_expired_explicitly_request_current"]],
  ['FORCE_RELEASE_PREVIEW_CHANGED',[409,"msg.affected_jobs_have_changed_no_partial"]],
  ['FORCE_RELEASE_REQUEST_IN_PROGRESS',[409,"msg.release_request_already_being_processed_do"]],
  ['FORCE_RELEASE_REQUEST_REUSED',[409,"msg.request_key_belongs_different_release_selection"]],
  ['FORCE_RELEASE_SELECTION_TOO_LARGE',[409,"msg.too_many_maintenance_jobs_no_jobs"]],
  ['FORCE_RELEASE_STORED_INVALID',[503,"msg.release_record_maintenance_assignment_not_reliably"]],
  ['FORCE_RELEASE_PREVIEW_UNCONFIRMED',[503,"msg.release_preview_not_confirmed_no_automatic"]],
  ['FORCE_RELEASE_WRITE_UNCONFIRMED',[503,"msg.forced_release_not_confirmed_read_status"]],
  ['MAINTENANCE_EXECUTOR_UNAVAILABLE',[503,"msg.running_these_maintenance_actions_has_not"]]
]);
function failure(error: unknown): { code: string; status: number; message: string } {
  try {
    if (error && typeof error === 'object') {
      const code: unknown = Object.getOwnPropertyDescriptor(error,'message')?.value;
      if (typeof code === 'string') {
        const known = failures.get(code);
        if (known) return { code, status: known[0], message: t(known[1]) };
      }
    }
  } catch { /* Never disclose exception objects or getters. */ }
  return { code: 'MAINTENANCE_REQUEST_UNCONFIRMED', status: 503,
    message: t("msg.request_not_confirmed_check_status_with") };
}

// Registration is explicit. The parent supplies its existing cookie/session authorization callback.
// A successful confirmation accepts an intent only; it does not claim completed execution.
export function registerRouterMaintenanceRoutes(app: FastifyInstance, options: {
  pool: Pick<Pool,'connect'>;
  authorize: (request: FastifyRequest) => boolean;
  executionEnabled?: boolean;
  forceReleaseEnabled?: boolean;
  now?: () => number;
}): void {
  if (typeof options.authorize !== 'function') throw new Error('MAINTENANCE_ROUTE_CONFIGURATION_INVALID');
  const origin = process.env.ADMIN_PUBLIC_ORIGIN?.trim();
  try {
    const url = new URL(origin ?? '');
    if (!origin || url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error();
  } catch { throw new Error('MAINTENANCE_ROUTE_CONFIGURATION_INVALID'); }
  const executionEnabled = options.executionEnabled === true;
  const forceReleaseEnabled = options.forceReleaseEnabled === true;
  app.register(async function routerMaintenanceScope(scope) {
    const base = '/api/maintenance/router-maintenance';
    const actors = new WeakMap<FastifyRequest,string>();
    const store = createRouterMaintenanceStore({ pool: options.pool, executionEnabled, forceReleaseEnabled, now: options.now });
    scope.addHook('onRequest', async (_request,reply) => {
      reply.header('Cache-Control','no-store, no-cache, must-revalidate, private');
      reply.header('Pragma','no-cache'); reply.header('Expires','0');
    });
    registerAdminAuthGuard(scope);
    scope.addHook('preHandler', async (request,reply) => {
      try {
        const actor = getRequestActor(request.headers);
        if (authenticated(actor) && actor.subject && !actor.subject.startsWith('system:') && options.authorize(request) === true) {
          actors.set(request,actor.subject); return;
        }
      } catch { /* Authorization failure is always closed. */ }
      return reply.code(403).send({ code: 'MAINTENANCE_FORBIDDEN', error: t("msg.superadmin_unlock_required") });
    });
    function actor(request: FastifyRequest): string {
      const value = actors.get(request);
      if (!value) throw new Error('MAINTENANCE_ACTOR_INVALID');
      return value;
    }
    function writeAllowed(request: FastifyRequest, reply: FastifyReply, action: string): boolean {
      if (!isSameOriginAdminAction(request.headers, origin, action) ||
          headerCount(request,'origin') !== 1 || headerCount(request,'x-guest-admin-action') !== 1) {
        reply.code(403).send({ code: 'MAINTENANCE_ORIGIN_INVALID', error: t("msg.same_origin_confirmed_admin_action_required") }); return false;
      }
      const contentType = request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0].trim().toLowerCase() !== 'application/json') {
        reply.code(415).send({ code: 'MAINTENANCE_JSON_REQUIRED', error: t("msg.json_content_required") }); return false;
      }
      return true;
    }
    function invalid(reply: FastifyReply) {
      return reply.code(400).send({ code: 'MAINTENANCE_SELECTION_INVALID', error: t("msg.invalid_additional_input_fields") });
    }
    function unavailable(reply: FastifyReply) {
      return reply.code(503).send({ code: 'MAINTENANCE_EXECUTOR_UNAVAILABLE', error: t("msg.running_these_maintenance_actions_has_not") });
    }
    async function perform(request: FastifyRequest, reply: FastifyReply, phase: string, work: () => Promise<Job | Batch>) {
      const startedAt = Date.now();
      const observing = phase === 'status' || phase === 'batch-status';
      const context = { component: 'admin_maintenance', requestId: request.id, actor: actors.get(request) ?? null, phase };
      if (!observing) {
        try {
          request.log.debug({ ...context, event: 'router_maintenance_request_started', outcome: 'started' }, 'Admin maintenance request started');
        } catch { /* Logging cannot change execution. */ }
      }
      try {
        const job = await work();
        const pending = job && ('status' in job ? job.status === 'execution_pending' : job.confirmed && job.jobs.some(child => child.status === 'execution_pending' || child.status === 'executing'));
        const statusCode = (phase === 'confirm' || phase === 'batch-confirm') && pending ? 202 : 200;
        if (!observing) {
          try {
            request.log.info({ ...context, event: 'router_maintenance_request_result',
              jobId: job?.id ?? null, action: job && actionNames.includes(job.action) ? job.action : null,
              targetCount: job ? 'jobs' in job ? job.jobs.length : 1 : 0,
              confirmed: job?.confirmed ?? false, statusCode,
              outcome: statusCode === 202 ? 'accepted' : 'succeeded',
              executionCompleted: job ? 'jobs' in job ? job.confirmed && job.jobs.every(child => child.status === 'succeeded') : job.confirmed && job.status === 'succeeded' : false,
              durationMs: Date.now() - startedAt }, 'Admin maintenance request result; acceptance is not execution completion');
          } catch { /* Logging cannot change the response or repeat work. */ }
        }
        return reply.code(statusCode)
          .send({ executionEnabled, actions: executionEnabled ? [...actionNames] : [], ...(phase.startsWith('batch-') ? { batch: job } : { job }) });
      } catch (error) {
        const problem = failure(error);
        try {
          const details = { ...context, event: 'router_maintenance_request_result', code: problem.code,
            statusCode: problem.status, durationMs: Date.now() - startedAt,
            outcome: problem.status === 503 ? 'unconfirmed' : 'rejected' };
          if (problem.code === 'MAINTENANCE_REQUEST_UNCONFIRMED') request.log.error(details, 'Admin maintenance request outcome unconfirmed');
          else request.log.warn(details, 'Admin maintenance request rejected');
        } catch { /* Logging cannot change the response. */ }
        return reply.code(problem.status).send({ code: problem.code, error: problem.message });
      }
    }
    async function performRelease(request: FastifyRequest,reply: FastifyReply,phase: 'status'|'preview'|'confirm',work: () => ReturnType<Store['forceRelease']['get']>) {
      const startedAt=Date.now();
      try {
        const release=await work();
        if (!release) return reply.code(404).send({code:'FORCE_RELEASE_PREVIEW_NOT_FOUND',error:t("msg.no_own_release_preview_found")});
        if (phase!=='status') try {
          request.log.info({component:'admin_maintenance',event:'maintenance_force_release_result',requestId:request.id,actor:actor(request),phase,
            approvalId:release.id,targetCount:release.registrationIds.length,released:release.status==='released',originalSuccessClaimed:false,durationMs:Date.now()-startedAt},'Administrative force release; not original execution success');
        } catch { /* Logging cannot change or repeat a release. */ }
        return reply.send({forceReleaseEnabled,scope:'maintenance',release});
      } catch(error) {
        const problem=failure(error);
        try {request.log.warn({component:'admin_maintenance',event:'maintenance_force_release_unconfirmed',requestId:request.id,actor:actor(request),phase,code:problem.code,statusCode:problem.status,durationMs:Date.now()-startedAt},'Force release not confirmed; no automatic retry');} catch { /* Never expose raw errors or bodies. */ }
        return reply.code(problem.status).send({code:problem.code,error:problem.message});
      }
    }
    scope.get<{Querystring:unknown}>(base+'/force-release',{config:{rateLimit:false}},async(request,reply)=>{
      const input=fields(request.query,['id']);if(!input||!recordId(input.id)) return invalid(reply);
      const id=input.id;
      return performRelease(request,reply,'status',()=>store.forceRelease.get(actor(request),id));
    });
    scope.post<{Body:unknown}>(base+'/force-release/preview',{bodyLimit:2048,config:{rateLimit:{max:3,timeWindow:'1 minute'}}},async(request,reply)=>{
      if(!writeAllowed(request,reply,'preview-router-maintenance-force-release')) return;
      const input=fields(request.body,['requestId','registrationIds']);
      if(!input||!requestId(input.requestId)||!Array.isArray(input.registrationIds)||input.registrationIds.length<1||input.registrationIds.length>25||!input.registrationIds.every(registrationId)||new Set(input.registrationIds).size!==input.registrationIds.length) return invalid(reply);
      if(!forceReleaseEnabled) return reply.code(503).send({code:'FORCE_RELEASE_DISABLED',error:t("msg.forced_release_has_not_been_unlocked")});
      const body={requestId:input.requestId,registrationIds:[...input.registrationIds] as number[]};
      return performRelease(request,reply,'preview',()=>store.forceRelease.preview(actor(request),body));
    });
    scope.post<{Body:unknown}>(base+'/force-release/confirm',{bodyLimit:8192,config:{rateLimit:{max:3,timeWindow:'1 minute'}}},async(request,reply)=>{
      if(!writeAllowed(request,reply,'confirm-router-maintenance-force-release')) return;
      const input=fields(request.body,['id','digest','confirmationText','confirmed']);
      if(!input||!recordId(input.id)||typeof input.digest!=='string'||!/^[a-f0-9]{64}$/.test(input.digest)||typeof input.confirmationText!=='string'||input.confirmationText.length<1||input.confirmationText.length>2000||input.confirmed!==true) return invalid(reply);
      if(!forceReleaseEnabled) return reply.code(503).send({code:'FORCE_RELEASE_DISABLED',error:t("msg.forced_release_has_not_been_unlocked")});
      const body={id:input.id,digest:input.digest,confirmationText:input.confirmationText,confirmed:true};
      return performRelease(request,reply,'confirm',()=>store.forceRelease.confirm(actor(request),body));
    });
    scope.get<{ Querystring: unknown }>(base, { config: { rateLimit: false } }, async (request,reply) => {
      const input = fields(request.query,['id','requestId'],[]);
      if (!input || input.id !== undefined && !recordId(input.id) || input.requestId !== undefined && !requestId(input.requestId) ||
          input.id !== undefined && input.requestId !== undefined) return invalid(reply);
      const selection: { id?: string; requestId?: string } = {};
      if (typeof input.id === 'string') selection.id = input.id;
      if (typeof input.requestId === 'string') selection.requestId = input.requestId;
      return perform(request,reply,'status',() => store.get(actor(request),selection));
    });
    scope.get<{ Querystring: unknown }>(base + '/batch', { config: { rateLimit: false } }, async (request,reply) => {
      const input = fields(request.query,['id','requestId'],[]);
      if (!input || (input.id === undefined) === (input.requestId === undefined) || input.id !== undefined && !recordId(input.id) || input.requestId !== undefined && !requestId(input.requestId)) return invalid(reply);
      const owner = actor(request);
      return perform(request,reply,'batch-status',async () => {
        let selected: string | undefined = typeof input.id === 'string' ? input.id : undefined;
        if (!selected) {
          const client = await options.pool.connect();
          let discard = true;
          try {
            const result = await client.query({ text: "SELECT id::text FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_maintenance_batch_preview' AND target_type='registration' AND result='success' AND metadata_json->>'requestId'=$2 ORDER BY id DESC LIMIT 1", values: [owner,(input.requestId as string).toLowerCase()], query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
            selected = result.rows[0]?.id;
            discard = false;
          } finally { client.release(discard); }
        }
        return selected ? store.getBatch(owner,selected) : null;
      });
    });
    scope.post<{ Body: unknown }>(base + '/batch/preview', { bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'preview-router-maintenance-batch')) return;
      const input = fields(request.body,['requestId','action','registrationIds']);
      if (!input || !requestId(input.requestId) || typeof input.action !== 'string' || !actionNames.includes(input.action as MaintenanceAction) ||
          !Array.isArray(input.registrationIds) || input.registrationIds.length < 1 || input.registrationIds.length > 25 || !input.registrationIds.every(registrationId) || new Set(input.registrationIds).size !== input.registrationIds.length) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { requestId: input.requestId, action: input.action as MaintenanceAction, registrationIds: [...input.registrationIds] as number[] };
      return perform(request,reply,'batch-preview',() => store.previewBatch(actor(request),body));
    });
    scope.post<{ Body: unknown }>(base + '/batch/confirm', { bodyLimit: 8192, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'confirm-router-maintenance-batch')) return;
      const input = fields(request.body,['id','digest','confirmationText','confirmed']);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) ||
          typeof input.confirmationText !== 'string' || input.confirmationText.length < 1 || input.confirmationText.length > 2000 || input.confirmed !== true) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { id: input.id, digest: input.digest, confirmationText: input.confirmationText, confirmed: true };
      return perform(request,reply,'batch-confirm',() => store.confirmBatch(actor(request),body));
    });
    scope.post<{ Body: unknown }>(base + '/batch/cancel', { bodyLimit: 1024, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'cancel-router-maintenance-batch')) return;
      const input = fields(request.body,['id','confirmed']);
      if (!input || !recordId(input.id) || input.confirmed !== true) return invalid(reply);
      const id = input.id;
      return perform(request,reply,'batch-cancel',() => store.cancelBatch(actor(request),id));
    });
    scope.get<{ Querystring: unknown }>(base + '/actions', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request,reply) => {
      const input = fields(request.query,['registrationId']);
      if (!input || typeof input.registrationId !== 'string' ||
          !/^[1-9][0-9]{0,9}$/.test(input.registrationId) || !registrationId(Number(input.registrationId))) return invalid(reply);
      const selected = Number(input.registrationId);
      let client: import('pg').PoolClient | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let discard = true;
      try {
        const connecting = options.pool.connect().then(value => {
          if (timedOut) { value.release(true); throw new Error('MAINTENANCE_ACQUIRE_TIMEOUT'); }
          return value;
        });
        client = await Promise.race([connecting,new Promise<import('pg').PoolClient>((_resolve,reject) => {
          timer = setTimeout(() => {
            timedOut = true; reject(new Error('MAINTENANCE_ACQUIRE_TIMEOUT'));
          },5000);
        })]);
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await client.query("SET LOCAL statement_timeout='12s'");
        await client.query("SET LOCAL idle_in_transaction_session_timeout='15s'");
        const owner = await client.query({
          text: 'SELECT EXISTS(SELECT 1 FROM public.registrations WHERE id=$1) AS present',
          values: [selected], query_timeout: 12000
        } as import('pg').QueryConfig & { query_timeout: number });
        const evidence = await loadMaintenanceRouterEvidence(client,options.now?.() ?? Date.now());
        const prefix = 'guest-' + selected + '-';
        const counts = { users: 0, sessions: 0, cookies: 0 };
        for (const kind of ['users','sessions','cookies'] as const) {
          for (const entry of evidence.snapshot[kind]) {
            const match = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(entry.username);
            if (match && entry.username.startsWith(prefix) && registrationId(Number(match[2]))) {
              counts[kind]++;
            }
          }
        }
        const presence = { database: owner.rows[0]?.present === true ? 'present' as const : 'absent' as const,
          router: counts.users + counts.sessions + counts.cookies > 0 ? 'present' as const : 'absent' as const };
        await client.query('COMMIT');
        discard = false;
        return reply.send({
          registrationId: selected, presence, routerCounts: counts,
          routerCheckedAt: evidence.checkedAt,
          applicableActions: superadminRecoveryActions(presence),
          executionEnabled: false
        });
      } catch (error) {
        timedOut = true;
        if (client) await client.query('ROLLBACK').catch(() => undefined);
        const problem = failure(error);
        return reply.code(problem.status).send({ code: problem.code, error: problem.message });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        client?.release(discard);
      }
    });
    scope.post<{ Body: unknown }>(base + '/preview', { bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'preview-router-maintenance')) return;
      const input = fields(request.body,['requestId','action','registrationId']);
      if (!input || !requestId(input.requestId) || typeof input.action !== 'string' || !actionNames.includes(input.action as MaintenanceAction) ||
          !registrationId(input.registrationId)) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { requestId: input.requestId, action: input.action as MaintenanceAction, registrationId: input.registrationId };
      return perform(request,reply,'preview',() => store.preview(actor(request),body));
    });
    scope.post<{ Body: unknown }>(base + '/confirm', { bodyLimit: 8192, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'confirm-router-maintenance')) return;
      const input = fields(request.body,['id','digest','confirmationText','confirmed']);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) ||
          typeof input.confirmationText !== 'string' || input.confirmationText.length < 1 || input.confirmationText.length > 2000 || input.confirmed !== true) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { id: input.id, digest: input.digest, confirmationText: input.confirmationText, confirmed: true };
      return perform(request,reply,'confirm',() => store.confirm(actor(request),body));
    });
    scope.post<{ Body: unknown }>(base + '/cancel', { bodyLimit: 1024, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request,reply) => {
      if (!writeAllowed(request,reply,'cancel-router-maintenance')) return;
      const input = fields(request.body,['id','confirmed']);
      if (!input || !recordId(input.id) || input.confirmed !== true) return invalid(reply);
      const id = input.id;
      return perform(request,reply,'cancel',() => store.cancel(actor(request),id));
    });
  });
}
