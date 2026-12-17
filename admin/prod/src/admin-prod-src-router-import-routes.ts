import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { type MessageKey, t } from "./admin-prod-src-i18n.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { getRequestActor } from './admin-prod-src-actor.js';
import { registerAdminAuthGuard } from './admin-prod-src-auth-guard.js';
import { createRouterImportStore } from './admin-prod-src-router-import-store.js';
import { adminDiagnosticCode, adminErrorCategory } from './admin-prod-src-logging.js';

type Store = Pick<ReturnType<typeof createRouterImportStore>, 'get' | 'preview' | 'confirm'> & Partial<Pick<ReturnType<typeof createRouterImportStore>, 'diagnose' | 'closeRejected' | 'getBatch' | 'previewBatch' | 'confirmBatch' | 'cancelBatch'>>;
type Job = Awaited<ReturnType<Store['get']>>;
type Batch = Awaited<ReturnType<ReturnType<typeof createRouterImportStore>['getBatch']>>;
function fields(value: unknown, allowed: string[], required = allowed): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  return Object.keys(data).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(data, key)) ? null : data;
}
function recordId(value: unknown): value is string { return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n; }
function requestId(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value); }
function registrationId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
function headerCount(request: FastifyRequest, name: string): number { return request.raw.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length; }
const failures = new Map<string, readonly [number, MessageKey]>([
  ['ROUTER_IMPORT_ACTOR_INVALID', [403, "msg.authenticated_administration_required"]],
  ['ROUTER_IMPORT_SELECTION_INVALID', [400, "msg.valid_unique_target_selection_required"]],
  ['ROUTER_IMPORT_CONFIRMATION_INVALID', [400, "msg.exact_confirmation_displayed_import_plan_required"]],
  ['ROUTER_IMPORT_PREVIEW_NOT_FOUND', [404, "msg.no_matching_own_import_job_found"]],
  ['ROUTER_IMPORT_BATCH_CHILD_OWNED', [409, "msg.job_belongs_batch_action_confirmation_completion"]],
  ['ROUTER_IMPORT_TARGET_EXISTS', [409, "msg.registration_device_id_router_account_already"]],
  ['ROUTER_IMPORT_ROUTER_ACCOUNT_ABSENT', [409, "msg.no_matching_router_account_was_found"]],
  ['ROUTER_IMPORT_LOCK_BUSY', [409, "msg.selection_already_being_processed_check_status"]],
  ['ROUTER_IMPORT_REQUEST_REUSED', [409, "msg.request_key_already_belongs_different_selection"]],
  ['ROUTER_IMPORT_PLAN_CHANGED', [409, "msg.inventory_preview_changed_expired_reconcile_again"]],
  ['ROUTER_IMPORT_TARGET_TOO_LARGE', [409, "msg.selection_exceeds_limited_scope_import"]],
  ['MAINTENANCE_TARGET_TOO_LARGE', [409, "msg.router_inventory_exceeds_limited_check_scope"]],
  ['MAINTENANCE_EVIDENCE_INVALID', [409, "msg.complete_successful_router_reconciliation_at_most"]],
  ['ROUTER_IMPORT_EXECUTOR_UNAVAILABLE', [503, "msg.router_import_has_not_been_unlocked"]]
]);
function importErrorDetails(error: unknown) {
  const seen = new Set<unknown>();
  let current = error, internalCode = 'unclassified', sqlState: string | null = null;
  const internal = new Set([...failures.keys(), 'ROUTER_IMPORT_STORED_JOB_INVALID', 'ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE', 'ROUTER_IMPORT_PREVIEW_UNCONFIRMED', 'ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED', 'ROUTER_IMPORT_ACQUIRE_TIMEOUT', 'ROUTER_IMPORT_CLOCK_INVALID']);
  const database = new Set(['42501','42P01','42703','42883','25006','23502','23503','23505','23514','22P02','22003','40001','40P01','55P03','57014']);
  for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    try {
      const message = Object.getOwnPropertyDescriptor(current, 'message')?.value, code = Object.getOwnPropertyDescriptor(current, 'code')?.value;
      if (typeof message === 'string' && internal.has(message) && internalCode === 'unclassified') internalCode = message;
      if (typeof code === 'string' && database.has(code) && sqlState === null) sqlState = code;
      current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
    } catch { break; }
  }
  return { internalCode, sqlState };
}
function problem(error: unknown) {
  try {
    if (error && typeof error === 'object') {
      const code: unknown = Object.getOwnPropertyDescriptor(error, 'message')?.value;
      const known = typeof code === 'string' ? failures.get(code) : undefined;
      if (known) return { code: code as string, status: known[0], message: t(known[1]) };
    }
  } catch { /* Never disclose original errors or invoke message getters. */ }
  return { code: 'ROUTER_IMPORT_REQUEST_UNCONFIRMED', status: 503, message: t("msg.request_not_confirmed_check_status_with") };
}

// Explicit registration only. Parent authorization must validate the existing
// superadmin session. The optional store is a trusted construction-time test seam,
// never a request field. No router IO or executor call occurs in this module.
export function registerRouterImportRoutes(app: FastifyInstance, options: {
  pool: Pick<Pool, 'connect'>; authorize: (request: FastifyRequest) => boolean;
  executionEnabled?: boolean; now?: () => number; store?: Store;
}): void {
  if (!options || typeof options.pool?.connect !== 'function' || typeof options.authorize !== 'function' ||
      options.executionEnabled !== undefined && typeof options.executionEnabled !== 'boolean' || options.now !== undefined && typeof options.now !== 'function' ||
      options.store !== undefined && ['get','preview','confirm'].some(method => typeof options.store![method as keyof Store] !== 'function')) throw new Error('ROUTER_IMPORT_ROUTE_CONFIGURATION_INVALID');
  const origin = process.env.ADMIN_PUBLIC_ORIGIN?.trim();
  try {
    const url = new URL(origin ?? '');
    if (!origin || url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error();
  } catch { throw new Error('ROUTER_IMPORT_ROUTE_CONFIGURATION_INVALID'); }
  const executionEnabled = options.executionEnabled === true;
  app.register(async function routerImportScope(scope) {
    const base = '/api/maintenance/router-import';
    const actors = new WeakMap<FastifyRequest, string>();
    const store = options.store ?? createRouterImportStore({ pool: options.pool, executionEnabled, now: options.now });
    scope.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, private'); reply.header('Pragma', 'no-cache'); reply.header('Expires', '0');
    });
    registerAdminAuthGuard(scope);
    scope.addHook('preHandler', async (request, reply) => {
      try {
        const actor = getRequestActor(request.headers);
        if (authenticated(actor) && actor.subject && !actor.subject.startsWith('system:') && options.authorize(request) === true) { actors.set(request, actor.subject); return; }
      } catch { /* Authorization failures are closed. */ }
      return reply.code(403).send({ code: 'ROUTER_IMPORT_FORBIDDEN', error: t("msg.superadmin_unlock_required") });
    });
    function actor(request: FastifyRequest): string { const value = actors.get(request); if (!value) throw new Error('ROUTER_IMPORT_ACTOR_INVALID'); return value; }
    function writeAllowed(request: FastifyRequest, reply: FastifyReply, action: string): boolean {
      if (!isSameOriginAdminAction(request.headers, origin, action) || headerCount(request, 'origin') !== 1 || headerCount(request, 'x-guest-admin-action') !== 1) {
        reply.code(403).send({ code: 'ROUTER_IMPORT_ORIGIN_INVALID', error: t("msg.same_origin_confirmed_admin_action_required") }); return false;
      }
      const type = request.headers['content-type'];
      if (typeof type !== 'string' || type.split(';', 1)[0].trim().toLowerCase() !== 'application/json') { reply.code(415).send({ code: 'ROUTER_IMPORT_JSON_REQUIRED', error: t("msg.json_content_required") }); return false; }
      return true;
    }
    function invalid(reply: FastifyReply) { return reply.code(400).send({ code: 'ROUTER_IMPORT_SELECTION_INVALID', error: t("msg.invalid_additional_input_fields") }); }
    function unavailable(reply: FastifyReply) { return reply.code(503).send({ code: 'ROUTER_IMPORT_EXECUTOR_UNAVAILABLE', error: t("msg.router_import_has_not_been_unlocked") }); }
    async function perform(request: FastifyRequest, reply: FastifyReply, phase: 'status' | 'preview' | 'confirm' | 'close-rejected', work: () => Promise<Job>) {
      try {
        const job = await work();
        return reply.code(phase === 'confirm' && job?.status === 'execution_pending' ? 202 : 200).send({ executionEnabled, actions: executionEnabled ? ['import_router'] : [], job });
      } catch (error) {
        const failure = problem(error);
        let errorCode = adminDiagnosticCode(error), internalCode = 'unclassified';
        try {
          if (error && typeof error === 'object') {
            const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;
            const message: unknown = Object.getOwnPropertyDescriptor(error, 'message')?.value;
            if (typeof code === 'string' && ['42501','42P01','42703','42883','25006'].includes(code)) errorCode = code;
            if (typeof message === 'string' && ['ROUTER_IMPORT_STORED_JOB_INVALID','ROUTER_IMPORT_PREVIEW_UNCONFIRMED','ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED','ROUTER_IMPORT_ACQUIRE_TIMEOUT','ROUTER_IMPORT_CLOCK_INVALID'].includes(message)) internalCode = message;
          }
        } catch { /* Do not invoke getters or disclose arbitrary error values. */ }
        try { request.log.warn({ event: 'router_import_request_result', component: 'admin_maintenance', requestId: request.id, phase, code: failure.code, errorCode, internalCode, reason: adminErrorCategory(error), outcome: failure.status === 503 ? 'unconfirmed' : 'rejected' }, 'Admin import request'); } catch { /* Logging must not change the response. */ }
        return reply.code(failure.status).send({ code: failure.code, error: failure.message });
      }
    }
    scope.get<{ Querystring: unknown }>(base, { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
      const input = fields(request.query, ['id','requestId'], []);
      if (!input || input.id !== undefined && !recordId(input.id) || input.requestId !== undefined && !requestId(input.requestId) || input.id !== undefined && input.requestId !== undefined) return invalid(reply);
      const selection: { id?: string; requestId?: string } = {};
      if (typeof input.id === 'string') selection.id = input.id; if (typeof input.requestId === 'string') selection.requestId = input.requestId;
      return perform(request, reply, 'status', () => store.get(actor(request), selection));
    });
    async function performBatch(reply: FastifyReply, work: () => Promise<Batch>, confirming = false) {
      try { const batch = await work(); if (!batch) return reply.code(404).send({ code: 'ROUTER_IMPORT_PREVIEW_NOT_FOUND', error: t("msg.no_own_import_batch_job_found") }); return reply.code(confirming && batch.confirmed && batch.jobs.some(job => ['execution_pending','executing'].includes(job.status)) ? 202 : 200).send({ executionEnabled, actions: executionEnabled ? ['import_router'] : [], batch }); }
      catch (error) { const failure = problem(error); return reply.code(failure.status).send({ code: failure.code, error: failure.message }); }
    }
    scope.get<{ Querystring: unknown }>(base + '/batch', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
      const input = fields(request.query, ['id','requestId'], []);
      if (!input || (input.id === undefined) === (input.requestId === undefined) || input.id !== undefined && !recordId(input.id) || input.requestId !== undefined && !requestId(input.requestId)) return invalid(reply);
      const get = store.getBatch;
      if (typeof get !== 'function') return unavailable(reply);
      const lookup = typeof input.id === 'string' ? { id: input.id } : { requestId: input.requestId as string };
      return performBatch(reply, () => get(actor(request), lookup));
    });
    for (const phase of ['preview','confirm','cancel'] as const) scope.post<{ Body: unknown }>(base + '/batch/' + phase, { bodyLimit: 16384, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
      if (!writeAllowed(request, reply, phase + '-router-import-batch')) return;
      const input = fields(request.body, phase === 'preview' ? ['requestId','registrationIds'] : phase === 'confirm' ? ['id','digest','confirmationText','confirmed'] : ['id','confirmed']);
      if (!input || (phase === 'preview' ? !requestId(input.requestId) || !Array.isArray(input.registrationIds) || input.registrationIds.length < 1 || input.registrationIds.length > 25 || !input.registrationIds.every(registrationId) || new Set(input.registrationIds).size !== input.registrationIds.length : !recordId(input.id) || input.confirmed !== true || phase === 'confirm' && (typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmationText.length < 1 || input.confirmationText.length > 2000))) return invalid(reply);
      if (phase !== 'cancel' && !executionEnabled) return unavailable(reply);
      if (phase === 'preview') {
        if (typeof store.previewBatch !== 'function') return unavailable(reply);
        const body = { requestId: input.requestId as string, registrationIds: input.registrationIds };
        return performBatch(reply, () => store.previewBatch!(actor(request), body));
      }
      if (phase === 'confirm') {
        if (typeof store.confirmBatch !== 'function') return unavailable(reply);
        const body = { id: input.id as string, digest: input.digest as string, confirmationText: input.confirmationText as string, confirmed: true };
        return performBatch(reply, () => store.confirmBatch!(actor(request), body), true);
      }
      if (typeof store.cancelBatch !== 'function') return unavailable(reply);
      const body = { id: input.id as string, confirmed: true };
      return performBatch(reply, () => store.cancelBatch!(actor(request), body));
    });
    scope.get<{ Querystring: unknown }>(base + '/diagnosis', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
      const input = fields(request.query, ['id']);
      if (!input || !recordId(input.id)) return invalid(reply);
      if (typeof store.diagnose !== 'function') return reply.code(503).send({ code: 'ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE', error: t("msg.diagnosis_currently_not_available") });
      try {
        const diagnosis = await store.diagnose(actor(request), input.id);
        if (!diagnosis) return reply.code(404).send({ code: 'ROUTER_IMPORT_PREVIEW_NOT_FOUND', error: t("msg.no_matching_own_import_job_found") });
        if (diagnosis.status === 'invalid' && 'validationIssues' in diagnosis) {
          try { request.log.warn({ event: 'router_import_validation_failed', component: 'admin_maintenance', requestId: request.id, approvalId: input.id, registrationId: diagnosis.registrationId, phase: 'diagnosis', code: diagnosis.errorCode, validationIssues: diagnosis.validationIssues, storedJobEvidence: diagnosis.storedJobEvidence, inventoryChecked: false, executionMarkerPresent: diagnosis.executionMarkerPresent, canConfirm: false, canRetry: false, outcome: 'invalid_stored_job' }, 'Admin import validation failed'); } catch { /* Logging must not change the read-only diagnosis. */ }
        }
        return reply.code(200).send({ diagnosis, requestId: request.id });
      } catch (error) {
        const failure = problem(error);
        try { request.log.error({ event: 'router_import_diagnosis_result', component: 'admin_maintenance', requestId: request.id, approvalId: input.id, phase: 'diagnosis', code: failure.code, errorCode: adminDiagnosticCode(error), ...importErrorDetails(error), reason: adminErrorCategory(error), canConfirm: false, canRetry: false, outcome: 'unconfirmed' }, 'Admin import diagnosis failed'); } catch { /* Preserve the sanitized response. */ }
        return reply.code(failure.status).send({ code: failure.status === 503 ? 'ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE' : failure.code, error: failure.status === 503 ? t("msg.diagnosis_not_available_no_change_retry") : failure.message });
      }
    });
    scope.post<{ Body: unknown }>(base + '/close-rejected', { bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
      if (!writeAllowed(request, reply, 'close-rejected-router-import')) return;
      const input = fields(request.body, ['id','digest','confirmed']);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || input.confirmed !== true) return invalid(reply);
      if (typeof store.closeRejected !== 'function') return reply.code(503).send({ code: 'ROUTER_IMPORT_RECOVERY_UNAVAILABLE', error: t("msg.checked_job_completion_currently_not_available") });
      const body = { id: input.id, digest: input.digest, confirmed: true };
      return perform(request, reply, 'close-rejected', () => store.closeRejected!(actor(request), body));
    });
    scope.post<{ Body: unknown }>(base + '/preview', { bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
      if (!writeAllowed(request, reply, 'preview-router-import')) return;
      const input = fields(request.body, ['requestId','registrationId']);
      if (!input || !requestId(input.requestId) || !registrationId(input.registrationId)) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { requestId: input.requestId, registrationId: input.registrationId };
      return perform(request, reply, 'preview', () => store.preview(actor(request), body));
    });
    scope.post<{ Body: unknown }>(base + '/confirm', { bodyLimit: 8192, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
      if (!writeAllowed(request, reply, 'confirm-router-import')) return;
      const input = fields(request.body, ['id','digest','confirmationText','confirmed']);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmationText.length < 1 || input.confirmationText.length > 2000 || input.confirmed !== true) return invalid(reply);
      if (!executionEnabled) return unavailable(reply);
      const body = { id: input.id, digest: input.digest, confirmationText: input.confirmationText, confirmed: true };
      return perform(request, reply, 'confirm', () => store.confirm(actor(request), body));
    });
  });
}
