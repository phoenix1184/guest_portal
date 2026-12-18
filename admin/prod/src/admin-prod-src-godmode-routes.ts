import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { registerBudgetResetRoute } from "./admin-prod-src-budget-reset.js";
import { t } from "./admin-prod-src-i18n.js";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { compareRouterState } from "./admin-prod-src-router-reconciliation.js";
import type { RouterSnapshot } from "./admin-prod-src-guest-revocation.js";
import { getRequestActor } from "./admin-prod-src-actor.js";
import { registerAdminAuthGuard } from "./admin-prod-src-auth-guard.js";
import { createGodmodeCredentials, type GodmodeCredentials } from "./admin-prod-src-godmode-credentials.js";
import { createGodmodeSessions, GODMODE_SESSION_TTL_MS } from "./admin-prod-src-godmode-sessions.js";
import { onAdminLogout } from "./admin-prod-src-logout-hooks.js";
import { registerRouterMaintenanceRoutes } from "./admin-prod-src-router-maintenance-routes.js";
import { registerRouterImportRoutes } from "./admin-prod-src-router-import-routes.js";
import { createRouterCleanupBatchStore, RouterCleanupBatchStoreConflict } from "./admin-prod-src-router-cleanup-batch-store.js";

export const GODMODE_COOKIE_NAME = "__Host-guestportal-godmode";
const cookieFlags = "Path=/; HttpOnly; Secure; SameSite=Strict";

function readToken(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  const matches = value.split(";").map(part => part.trim())
    .filter(part => part.startsWith(GODMODE_COOKIE_NAME + "="));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(GODMODE_COOKIE_NAME.length + 1);
  return token.length === 43 && /^[A-Za-z0-9_-]+$/.test(token) ? token : null;
}

function allowedAction(request: FastifyRequest, action: string): boolean {
  return isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), action);
}

function logEvent(logger: FastifyBaseLogger, level: "info" | "warn", fields: Record<string, unknown>): void {
  try { logger[level]({ component: "admin_maintenance", ...fields }, "Admin maintenance authentication event"); }
  catch { /* Authentication results must not depend on log availability. */ }
}

// Elevation alone never authorizes a cleanup. Confirmation binds a stored plan to its actor.
export function registerGodmodeRoutes(app: FastifyInstance, options: {
  credentials?: GodmodeCredentials;
  now?: () => number;
  pool?: Pick<Pool, "query"> & Partial<Pick<Pool, "connect">>;
} = {}): void {
  let maintenanceAuthorized: (request: FastifyRequest) => boolean = () => false;
  const elevationRoutes = new Set([
    "/api/maintenance/godmode",
    "/api/maintenance/godmode/unlock",
    "/api/maintenance/godmode/lock"
  ]);
  app.addHook("preHandler", async (request, reply) => {
    const route = request.routeOptions.url ?? "";
    if (route.startsWith("/api/maintenance/") && !elevationRoutes.has(route) &&
        !maintenanceAuthorized(request)) {
      return reply.code(403).send({ error: t("msg.superadmin_unlock_required") });
    }
  });
  app.register(async function godmodeScope(scope) {
    scope.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
      reply.header("Pragma", "no-cache");
      reply.header("Expires", "0");
    });
    registerAdminAuthGuard(scope);
    const credentials = options.credentials ?? createGodmodeCredentials();
    const sessions = createGodmodeSessions(credentials, options.now ?? Date.now);
    // A local logout also ends the elevated session, so the same user cannot pick it up again after logging back in.
    onAdminLogout(subject => { sessions.revokeSubject(subject); });
    maintenanceAuthorized = request => {
      const actor = getRequestActor(request.headers);
      return authenticated(actor) && !!actor.subject &&
        sessions.inspect(actor, readToken(request.headers.cookie)) !== null;
    };

    {
      const maintenancePool = {
        async connect() {
          const database = options.pool ?? (await import("./admin-prod-src-db.js")).pool;
          if (typeof database.connect !== "function") throw new Error("MAINTENANCE_DATABASE_UNAVAILABLE");
          return database.connect();
        }
      } as Pick<Pool, "connect">;
      registerRouterMaintenanceRoutes(scope, {
        pool: maintenancePool, authorize: maintenanceAuthorized, executionEnabled: true, forceReleaseEnabled: true,
        ...(options.now ? { now: options.now } : {})
      });
      registerBudgetResetRoute(scope, { pool: maintenancePool, authorize: maintenanceAuthorized });
      const importFlag = process.env.ROUTER_IMPORT_ENABLED?.trim();
      if (importFlag !== undefined && importFlag !== "" && !["true", "false"].includes(importFlag)) {
        throw new Error("ROUTER_IMPORT_ENABLE_INVALID");
      }
      registerRouterImportRoutes(scope, {
        pool: maintenancePool, authorize: maintenanceAuthorized, executionEnabled: importFlag === "true",
        ...(options.now ? { now: options.now } : {})
      });
    }

    scope.get("/api/maintenance/godmode", async (request, reply) => {
      const actor = getRequestActor(request.headers);
      if (!authenticated(actor) || !actor.subject) {
        return reply.code(403).send({ error: t("msg.authenticated_administration_required") });
      }
      const current = sessions.inspect(actor, readToken(request.headers.cookie));
      return { enabled: credentials.enabled, active: current !== null, expiresAt: current?.expiresAt ?? null };
    });

    scope.post<{ Body: unknown }>("/api/maintenance/godmode/unlock", {
      bodyLimit: 8192,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = getRequestActor(request.headers);
      if (!authenticated(actor) || !actor.subject || !allowedAction(request, "godmode-unlock")) {
        return reply.code(403).send({ error: t("msg.authenticated_same_origin_admin_action_required_2") });
      }
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => key !== "password") ||
          !("password" in body) || typeof body.password !== "string" ||
          body.password.length < 1 || body.password.length > 1024) {
        return reply.code(400).send({ error: t("msg.valid_password_input_required") });
      }
      const result = await sessions.unlock(actor, body.password);
      if (result.status !== "unlocked") {
        const statusCode = result.status === "rate_limited" ? 429 : result.status === "busy" ? 409 : 403;
        if (result.status === "rate_limited") reply.header("Retry-After", String(result.retryAfter));
        if (result.status === "busy") reply.header("Retry-After", "1");
        logEvent(request.log, "warn", { event: "admin_godmode_unlock_rejected", actor: actor.subject,
          requestId: request.id, phase: "unlock", outcome: "rejected", reason: result.status });
        return reply.code(statusCode).send({ status: result.status, error: t("msg.maintenance_mode_has_not_been_unlocked") });
      }
      reply.header("Set-Cookie", GODMODE_COOKIE_NAME + "=" + result.token + "; " + cookieFlags +
        "; Max-Age=" + String(GODMODE_SESSION_TTL_MS / 1000));
      logEvent(request.log, "info", { event: "admin_godmode_unlocked", actor: actor.subject,
        requestId: request.id, phase: "unlock", outcome: "succeeded" });
      return { status: "unlocked", expiresAt: result.expiresAt };
    });

    scope.post<{ Body: unknown }>("/api/maintenance/godmode/lock", {
      bodyLimit: 1024,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = getRequestActor(request.headers);
      if (!authenticated(actor) || !actor.subject || !allowedAction(request, "godmode-lock")) {
        return reply.code(403).send({ error: t("msg.authenticated_same_origin_admin_action_required_2") });
      }
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => key !== "confirmed") || !("confirmed" in body) || body.confirmed !== true) {
        return reply.code(400).send({ error: t("msg.confirmation_required") });
      }
      const revoked = sessions.revoke(actor, readToken(request.headers.cookie));
      reply.header("Set-Cookie", GODMODE_COOKIE_NAME + "=; " + cookieFlags + "; Max-Age=0");
      logEvent(request.log, "info", { event: "admin_godmode_locked", actor: actor.subject,
        requestId: request.id, phase: "lock", outcome: "succeeded", revoked });
      return { status: "locked" };
    });

    const uuid = (value: unknown): value is string => typeof value === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
    const username = (value: unknown): value is string => typeof value === "string" && value.length <= 160 &&
      /^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(value);
    function cleanupActor(request: FastifyRequest): string | null {
      const actor = getRequestActor(request.headers);
      return maintenanceAuthorized(request) && authenticated(actor) && actor.subject &&
        actor.subject.length <= 256 ? actor.subject : null;
    }
    function cleanupBody(value: unknown, keys: string[]): Record<string, unknown> | null {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) return null;
      return value as Record<string, unknown>;
    }
    async function cleanupQuery(text: string, values: unknown[] = []) {
      const pool = options.pool ?? (await import("./admin-prod-src-db.js")).pool;
      return pool.query({ text, values, query_timeout: 12000 } as import("pg").QueryConfig & { query_timeout: number });
    }
    // Membership is permanent and independent of batch state or caller identity.
    const cleanupBatchOwned = `EXISTS (SELECT 1 FROM public.admin_audit_log batch
      WHERE batch.action='router_cleanup_batch_preview'
        AND batch.target_type='router_cleanup_batch'
        AND batch.metadata_json->'childIds' @> jsonb_build_array(job.id::text))`;
    const cleanupBatchConflict = { error: t("msg.job_belongs_batch_action_confirmation_cancellation") };
    async function cleanupJob(actor: string, id?: string) {
      const result = await cleanupQuery(`SELECT id,target_username,status,requested_at,completed_at,
        plan_json,plan_digest,plan_expires_at,confirmed_digest,result_json,error_code,${cleanupBatchOwned} AS batch_owned
        FROM public.router_cleanup_jobs AS job WHERE requested_by=$1` +
        (id ? " AND id=$2" : ` AND status IN ('preview_pending','preview_running','awaiting_confirmation',
          'execution_pending','executing','needs_review') ORDER BY requested_at DESC,id DESC LIMIT 1`), id ? [actor, id] : [actor]);
      return result.rows[0] ?? null;
    }
    function publicCleanupJob(job: Record<string, any> | null) {
      if (!job) return null;
      const canConfirm = job.batch_owned !== true && job.status === "awaiting_confirmation" &&
        new Date(job.plan_expires_at).getTime() > Date.now() && !!job.plan_json?.entries;
      return { id: job.id, username: job.target_username, status: job.status,
        requestedAt: job.requested_at, completedAt: job.completed_at,
        expiresAt: job.plan_expires_at, digest: job.plan_digest, canConfirm, batchOwned: job.batch_owned === true,
        preview: canConfirm ? job.plan_json.entries : null,
        result: job.result_json, errorCode: job.error_code };
    }
    const deletionGate = (name: string) => { const value=process.env[name]?.trim(); if (value!==undefined && value!=='' && value!=='true' && value!=='false') throw new Error('DELETION_GATE_CONFIGURATION_INVALID'); return value!=='false'; };
    const deletionCapabilities = Object.freeze({ delete_router: deletionGate('ROUTER_CLEANUP_ENABLED'), delete_guest: deletionGate('GUEST_DELETION_ENABLED') });
    scope.addHook('preHandler', async (request,reply) => {
      const route=request.routeOptions.url ?? '', action=route.startsWith('/api/maintenance/router-cleanup/') ? 'delete_router' : route.startsWith('/api/maintenance/guest-deletion-takeover/') ? 'delete_guest' : null;
      if (request.method==='POST' && action && !deletionCapabilities[action] && !route.endsWith('/cancel')) return reply.code(503).send({ code:'DELETION_EXECUTOR_DISABLED',error:t("msg.deletion_path_locked_on_server_status") });
    });
    scope.get('/api/maintenance/batch-capabilities', { config:{ rateLimit:false } }, async (request,reply) => {
      if (!cleanupActor(request)) return reply.code(403).send({ error:t("msg.superadmin_unlock_required") });
      if (Object.keys(request.query as object).length) return reply.code(400).send({ error:t("msg.no_query_parameters_allowed") });
      return { actions:Object.entries(deletionCapabilities).filter(([,enabled]) => enabled).map(([action]) => action) };
    });
    scope.get('/api/maintenance/batch-overview', { config:{ rateLimit:false } }, async (request,reply) => {
      const actor=cleanupActor(request); if (!actor || actor.startsWith('system:')) return reply.code(403).send({ error:t("msg.superadmin_unlock_required") });
      if (Object.keys(request.query as object).length) return reply.code(400).send({ error:t("msg.no_query_parameters_allowed") });
      try {
        const result=await cleanupQuery("SELECT id::text,action,occurred_at,metadata_json FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND result='success' AND ((action='router_maintenance_batch_preview' AND target_type='registration') OR (action='router_import_batch_preview' AND target_type='router_import_batch') OR (action='router_cleanup_batch_preview' AND target_type='router_cleanup_batch') OR (action='guest_authoritative_deletion_batch_preview' AND target_type='guest_deletion_batch')) ORDER BY id DESC LIMIT 51",[actor]);
        const families:Record<string,string>={ router_maintenance_batch_preview:'maintenance',router_import_batch_preview:'import',router_cleanup_batch_preview:'cleanup',guest_authoritative_deletion_batch_preview:'deletion' };
        const entries=result.rows.slice(0,50).map(row => {
          const data=row.metadata_json, family=families[row.action], action=family==='maintenance' ? data?.action : family==='import' ? 'adopt_router' : family==='cleanup' ? 'delete_router' : 'delete_guest';
          const ids=data?.registrationIds, targets=data?.targets;
          const valid=!!data && data.schemaVersion===1 && uuid(data.requestId) && ['adopt_router','restore_router','delete_database','delete_router','delete_guest'].includes(action) && (family==='cleanup' ? Array.isArray(targets) && targets.length>=1 && targets.length<=25 && targets.every((target: any) => target?.kind==='router' && username(target.username)) : Array.isArray(ids) && ids.length>=1 && ids.length<=25 && ids.every((id: unknown) => typeof id==='number' && Number.isSafeInteger(id) && id>0 && id<=2147483647) && new Set(ids).size===ids.length);
          return { id:row.id,family,action:valid ? action : null,requestId:valid ? data.requestId : null,registrationIds:valid && family!=='cleanup' ? ids : [],targets:valid && family==='cleanup' ? targets.map((target: any) => ({kind:'router',username:target.username})) : [],createdAt:row.occurred_at,readable:valid };
        });
        return { entries,truncated:result.rows.length>50 };
      } catch { return reply.code(503).send({ code:'BATCH_OVERVIEW_UNAVAILABLE',error:t("msg.job_overview_not_available_no_change") }); }
    });
    const cleanupEndpoint = "/api/maintenance/router-cleanup";
    const cleanupUnavailable = { error: t("msg.cleanup_job_not_confirmed_reload_status") };
    const cleanupBatches = createRouterCleanupBatchStore({ pool: { async connect() {
      const database = options.pool ?? (await import("./admin-prod-src-db.js")).pool;
      if (typeof database.connect !== 'function') throw new Error('CLEANUP_BATCH_DATABASE_UNAVAILABLE');
      return database.connect();
    } }, executionEnabled: true, ...(options.now ? { now: options.now } : {}) });
    const batchRecordId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
    async function cleanupBatchResponse(reply: import('fastify').FastifyReply, work: () => ReturnType<typeof cleanupBatches.getBatch>, accepted = false) {
      try { const batch = await work(); if (!batch) return reply.code(404).send({ code: 'CLEANUP_BATCH_NOT_FOUND', error: t("msg.no_own_batch_job_found") }); return reply.code(accepted && ['preparing_preview','in_progress'].includes(batch.status) ? 202 : 200).send({ executionEnabled: true, actions: ['delete_router'], batch }); }
      catch (error) { const conflict = error instanceof RouterCleanupBatchStoreConflict; return reply.code(conflict ? 409 : 503).send({ code: conflict ? error.message : 'CLEANUP_BATCH_REQUEST_UNCONFIRMED', error: conflict ? t("msg.selection_preview_processing_state_not_approved") : t("msg.request_not_confirmed_check_status_no") }); }
    }
    scope.get<{ Querystring: unknown }>(cleanupEndpoint + '/batch', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
      const actor = cleanupActor(request); if (!actor) return reply.code(403).send({ error: t("msg.superadmin_unlock_required") });
      const raw = request.query, input = cleanupBody(raw, ['id']) ?? cleanupBody(raw, ['requestId']);
      if (!input || input.id !== undefined && !batchRecordId(input.id) || input.requestId !== undefined && !uuid(input.requestId)) return reply.code(400).send({ error: t("msg.unique_batch_id_request_key_required") });
      const lookup = typeof input.id === 'string' ? { id: input.id } : { requestId: input.requestId as string };
      return cleanupBatchResponse(reply, () => cleanupBatches.getBatch(actor, lookup));
    });
    for (const phase of ['preview','confirm','cancel'] as const) scope.post<{ Body: unknown }>(cleanupEndpoint + '/batch/' + phase, { bodyLimit: 16384, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (request, reply) => {
      const actor = cleanupActor(request), action = phase + '-router-cleanup-batch';
      const count = (name: string) => request.raw.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
      if (!actor || !allowedAction(request, action) || count('origin') !== 1 || count('x-guest-admin-action') !== 1) return reply.code(403).send({ error: t("msg.same_origin_superadmin_action_required") });
      if (typeof request.headers['content-type'] !== 'string' || request.headers['content-type'].split(';', 1)[0].trim().toLowerCase() !== 'application/json') return reply.code(415).send({ error: t("msg.json_content_required") });
      const input = cleanupBody(request.body, phase === 'preview' ? ['requestId','targets'] : phase === 'confirm' ? ['id','digest','confirmationText','confirmed'] : ['id','confirmed']);
      if (!input || (phase === 'preview' ? !uuid(input.requestId) || !Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 25 : !batchRecordId(input.id) || input.confirmed !== true || phase === 'confirm' && (typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmationText.length < 1 || input.confirmationText.length > 2000))) return reply.code(400).send({ error: t("msg.exact_selection_confirmation_required") });
      if (phase === 'preview') return cleanupBatchResponse(reply, () => cleanupBatches.previewBatch(actor, { requestId: input.requestId as string, targets: input.targets }), true);
      if (phase === 'confirm') return cleanupBatchResponse(reply, () => cleanupBatches.confirmBatch(actor, { id: input.id as string, digest: input.digest as string, confirmationText: input.confirmationText as string, confirmed: true }), true);
      return cleanupBatchResponse(reply, () => cleanupBatches.cancelBatch(actor, { id: input.id as string, confirmed: true }));
    });

    scope.get<{ Querystring: { id?: string } }>(cleanupEndpoint, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor) return reply.code(403).send({ error: t("msg.superadmin_unlock_required") });
      if (request.query.id !== undefined && !uuid(request.query.id)) return reply.code(400).send({ error: t("msg.invalid_job_id") });
      try { return { job: publicCleanupJob(await cleanupJob(actor, request.query.id)) }; }
      catch { return reply.code(503).send(cleanupUnavailable); }
    });

    scope.post<{ Body: unknown }>(cleanupEndpoint + "/preview", {
      bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || !allowedAction(request, "preview-router-cleanup")) return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required") });
      const body = cleanupBody(request.body, ["requestId", "username"]);
      if (!body || !uuid(body.requestId) || !username(body.username)) return reply.code(400).send({ error: t("msg.valid_target_selection_request_key_required") });
      try {
        await cleanupQuery(`INSERT INTO public.router_cleanup_jobs(id,requested_by,target_username)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [body.requestId, actor, body.username]);
        const job = await cleanupJob(actor, body.requestId);
        if (!job || job.target_username !== body.username) return reply.code(409).send({ error: t("msg.another_cleanup_job_pending_request_key") });
        return reply.code(202).send({ job: publicCleanupJob(job) });
      } catch { return reply.code(503).send(cleanupUnavailable); }
    });

    scope.post<{ Body: unknown }>(cleanupEndpoint + "/confirm", {
      bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || !allowedAction(request, "confirm-router-cleanup")) return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required") });
      const body = cleanupBody(request.body, ["id", "username", "digest", "confirmed"]);
      if (!body || !uuid(body.id) || !username(body.username) || body.confirmed !== true ||
          typeof body.digest !== "string" || !/^[a-f0-9]{64}$/.test(body.digest)) {
        return reply.code(400).send({ error: t("msg.exactly_confirmed_preview_required") });
      }
      try {
        const accepted = await cleanupQuery(`WITH stamp AS (SELECT clock_timestamp() AS at)
          UPDATE public.router_cleanup_jobs AS job SET status='execution_pending',
            confirmed_digest=$4,confirmed_at=stamp.at FROM stamp
          WHERE job.id=$1 AND job.requested_by=$2 AND job.target_username=$3 AND job.plan_digest=$4
            AND job.status='awaiting_confirmation' AND job.plan_expires_at>stamp.at
            AND NOT (${cleanupBatchOwned}) RETURNING job.id`,
          [body.id, actor, body.username, body.digest]);
        const job = await cleanupJob(actor, body.id);
        if (job?.batch_owned === true) return reply.code(409).send(cleanupBatchConflict);
        if (accepted.rows.length === 1) return reply.code(202).send({ job: publicCleanupJob(job) });
        if (job && job.target_username === body.username && job.confirmed_digest === body.digest &&
            ["execution_pending", "executing", "succeeded", "needs_review"].includes(job.status)) {
          return { job: publicCleanupJob(job) };
        }
        return reply.code(409).send({ error: t("msg.preview_expired_changed_not_approved_person") });
      } catch { return reply.code(503).send(cleanupUnavailable); }
    });

    scope.post<{ Body: unknown }>(cleanupEndpoint + "/cancel", {
      bodyLimit: 1024, config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || !allowedAction(request, "cancel-router-cleanup")) return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required") });
      const body = cleanupBody(request.body, ["id", "confirmed"]);
      if (!body || !uuid(body.id) || body.confirmed !== true) return reply.code(400).send({ error: t("msg.confirmed_job_id_required") });
      try {
        const changed = await cleanupQuery(`UPDATE public.router_cleanup_jobs AS job SET status='cancelled',completed_at=clock_timestamp()
          WHERE id=$1 AND requested_by=$2 AND status IN ('preview_pending','awaiting_confirmation','execution_pending')
            AND claim_token IS NULL AND NOT (${cleanupBatchOwned}) RETURNING id`, [body.id, actor]);
        const job = await cleanupJob(actor, body.id);
        if (job?.batch_owned === true) return reply.code(409).send(cleanupBatchConflict);
        if (changed.rows.length === 1 || job?.status === "cancelled") return { job: publicCleanupJob(job) };
        return reply.code(409).send({ error: t("msg.job_already_started_completed_cancellation_was") });
      } catch { return reply.code(503).send(cleanupUnavailable); }
    });

    // A preview records exact scope; only confirmation may requeue the existing delete intent.
    class AuthorityConflict extends Error {}
    const authorityEndpoint = "/api/maintenance/guest-deletion-takeover";
    const authorityId = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
    const registrationId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
    async function authorityTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
      const database = options.pool ?? (await import("./admin-prod-src-db.js")).pool;
      if (typeof database.connect !== "function") throw new Error("TRANSACTION_PORT_REQUIRED");
      const client = await database.connect();
      let broken = false;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout='3s'");
        await client.query("SET LOCAL statement_timeout='12s'");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => { broken = true; });
        throw error;
      } finally { client.release(broken); }
    }
    async function authorityOwner(client: PoolClient, id: number, plannedOperationId?: string) {
      const lock = await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS locked", [id]);
      if (!lock.rows[0]?.locked) throw new AuthorityConflict(t("msg.worker_actively_processing_registration_not_overridden"));
      const result = await client.query(`SELECT o.id AS operation_id,o.idempotency_key AS dispatch_key,o.operation_type,
        (extract(epoch FROM o.updated_at)*1000000)::text AS operation_version,
        (o.claim_token IS NOT NULL AND (o.lease_until IS NULL OR o.lease_until>clock_timestamp())) AS live_claim
        FROM public.registrations r JOIN public.guest_access_operations o
          ON o.id=r.access_revocation_operation_id AND o.registration_id=r.id
        WHERE r.id=$1
        FOR UPDATE OF r,o`, [id]);
      let owner = result.rows[0];
      if (!owner) {
        const fresh = await client.query("SELECT id,access_revocation_operation_id,('registration:'||(extract(epoch FROM updated_at)*1000000)::text) AS version FROM public.registrations WHERE id=$1 FOR UPDATE", [id]);
        if (!fresh.rows[0]) throw new AuthorityConflict(t("msg.registration_no_longer_exists_refresh_reconciliation"));
        if (fresh.rows[0].access_revocation_operation_id !== null) throw new AuthorityConflict(t("msg.existing_job_assignment_contradictory_no_deletion"));
        if (plannedOperationId !== undefined && !uuid(plannedOperationId)) throw new AuthorityConflict(t("msg.invalid_preview_job_binding"));
        owner = { operation_id: plannedOperationId ?? randomUUID(), dispatch_key: '', operation_type: 'delete_guest', live_claim: false,
          operation_version: fresh.rows[0].version, new_operation: true };
      }
      const queued = await client.query(`SELECT metadata_json FROM public.admin_audit_log
        WHERE id::text=split_part($1,':',2) AND action='guest_authoritative_deletion_confirmed'
          AND metadata_json->>'operationId'=$2`, [owner.dispatch_key, owner.operation_id]);
      const pending = queued.rows[0]?.metadata_json;
      if (pending?.executionState === 'execution_pending' && Number.isSafeInteger(pending.expiresAt) && pending.expiresAt > Date.now()) {
        throw new AuthorityConflict(t("msg.confirmed_takeover_already_waiting_worker_load"));
      }
      const producers = await client.query(`SELECT 1 FROM public.guest_activation_operations
        WHERE registration_id=$1 AND claim_token IS NOT NULL
          AND (lease_until IS NULL OR lease_until>clock_timestamp()-interval '2 minutes')
        UNION ALL SELECT 1 FROM public.guest_access_operations WHERE registration_id=$1 AND id<>$2
          AND claim_token IS NOT NULL AND (lease_until IS NULL OR lease_until>clock_timestamp()) LIMIT 1`, [id, owner.operation_id]);
      if (owner.live_claim || producers.rowCount) throw new AuthorityConflict(t("msg.worker_processing_still_active_only_recently"));
      return owner;
    }
    async function authorityJob(actor: string, id?: string, requestId?: string, readQuery: typeof cleanupQuery = cleanupQuery) {
      // Default workspace reads show current work, not the last historical receipt.
      // Explicit IDs/request keys retain complete outcome and idempotency lookup.
      const currentOnly = id || requestId ? "" : ` AND done.metadata_json IS NULL
        AND a.target_type='registration' AND a.metadata_json->>'scope'='registration_and_router'
        AND EXISTS (SELECT 1 FROM public.guest_access_operations current_operation
          JOIN public.registrations current_registration
            ON current_registration.id=current_operation.registration_id
            AND current_registration.access_revocation_operation_id=current_operation.id
          WHERE current_operation.id=CASE
            WHEN a.metadata_json->>'operationId' ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
            THEN (a.metadata_json->>'operationId')::uuid ELSE NULL END
            AND current_registration.id::text=a.target_id
            AND current_registration.access_revoked_at IS NOT NULL AND current_operation.operation_type='delete_guest'
            AND ((a.action='guest_authoritative_deletion_preview'
              AND a.metadata_json->>'executionState'='awaiting_confirmation'
              AND (extract(epoch FROM current_operation.updated_at)*1000000)::text=a.metadata_json->>'operationVersion'
              AND CASE WHEN jsonb_typeof(a.metadata_json->'expiresAt')='number'
                THEN (a.metadata_json->>'expiresAt')::numeric ELSE 0 END>extract(epoch FROM clock_timestamp())*1000)
            OR (a.action='guest_authoritative_deletion_confirmed'
              AND a.metadata_json->>'executionState' IN ('execution_pending','executing','needs_review')
              AND current_operation.idempotency_key='authoritative:'||a.id::text
              AND current_operation.requested_by=a.actor_id)))`;
      const result = await readQuery(`SELECT a.id::text,a.target_id,a.action,a.occurred_at,a.metadata_json,
        EXISTS(SELECT 1 FROM public.admin_audit_log batch WHERE batch.action='guest_authoritative_deletion_batch_preview' AND batch.target_type='guest_deletion_batch' AND batch.metadata_json->'childIds' @> jsonb_build_array(a.id::text)) AS batch_owned,
        done.metadata_json AS completion FROM public.admin_audit_log a
        LEFT JOIN LATERAL (SELECT metadata_json FROM public.admin_audit_log d
          WHERE d.action='guest_authoritative_deleted' AND d.result='success' AND d.actor_id=a.actor_id
            AND d.target_type='registration' AND d.target_id=a.target_id
            AND d.metadata_json->>'approvalId'=a.id::text ORDER BY d.id DESC LIMIT 1) done ON true
        WHERE a.actor_type='authentik_user' AND a.actor_id=$1
          AND a.action IN ('guest_authoritative_deletion_preview','guest_authoritative_deletion_confirmed')` +
        (id ? " AND a.id=$2::bigint" : requestId ? " AND a.metadata_json->>'requestId'=$2" : currentOnly) +
        " ORDER BY a.id DESC LIMIT 1", id || requestId ? [actor, id ?? requestId] : [actor]);
      const row = result.rows[0];
      if (!row) return null;
      const data = row.metadata_json ?? {};
      const states = ["awaiting_confirmation", "execution_pending", "executing", "needs_review"];
      let status = row.completion ? "succeeded" : states.includes(data.executionState) ? data.executionState : "needs_review";
      if (["awaiting_confirmation", "execution_pending"].includes(status) && data.expiresAt <= Date.now()) status = "expired";
      const canConfirm = row.action === 'guest_authoritative_deletion_preview' && status === "awaiting_confirmation" &&
        data.expiresAt > Date.now() && typeof data.planDigest === "string" && /^[a-f0-9]{64}$/.test(data.planDigest);
      return { id: row.id, registrationId: Number(row.target_id), status, confirmed: row.action === 'guest_authoritative_deletion_confirmed', requestedAt: row.occurred_at,
        expiresAt: data.expiresAt ?? null, digest: data.planDigest ?? null, canConfirm: row.batch_owned !== true && canConfirm,
        requiresTakeover: data.requiresTakeover !== false,
        confirmationText: "DELETE REGISTRATION " + row.target_id + " PERMANENTLY",
        deviceIds: Array.isArray(data.deviceIds) ? data.deviceIds : [],
        preview: canConfirm ? data.entries : null, result: row.completion ?? null, errorCode: data.errorCode ?? null };
    }
    type DeletionBinding = { id: string; registrationId: number; digest: string; databaseDigest: string };
    const deletionBatchAction = 'guest_authoritative_deletion_batch_preview';
    async function authorityDatabaseDigest(client: PoolClient, id: number) {
      const state = await client.query(`SELECT jsonb_build_object('registration',(SELECT to_jsonb(r) FROM public.registrations r WHERE r.id=$1),'devices',(SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id),'[]'::jsonb) FROM public.registration_devices d WHERE d.registration_id=$1),'logins',(SELECT COALESCE(jsonb_agg(to_jsonb(h) ORDER BY h.id),'[]'::jsonb) FROM public.hotspot_logins h WHERE h.registration_id=$1)) AS value`,[id]);
      return createHash('sha256').update(JSON.stringify(state.rows[0].value)).digest('hex');
    }
    function deletionSelection(value: unknown): number[] {
      if (!Array.isArray(value) || value.length < 1 || value.length > 25 || !value.every(registrationId) || new Set(value).size !== value.length) throw new AuthorityConflict(t("msg.select_1_25_unique_registrations"));
      return [...value].sort((a,b) => a-b);
    }
    async function deletionBatch(client: PoolClient, actor: string, lookup: { id?: string; requestId?: string }, locked = false) {
      const found = await client.query(`SELECT id::text,metadata_json FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND action=$3 AND target_type='guest_deletion_batch' AND result='success'` + (lookup.id ? ' AND id=$2::bigint' : " AND metadata_json->>'requestId'=$2") + ' ORDER BY id DESC LIMIT 1' + (locked ? ' FOR UPDATE' : ''),[actor,lookup.id ?? lookup.requestId,deletionBatchAction]);
      const row = found.rows[0]; if (!row) return null;
      const data = row.metadata_json as { schemaVersion: number; requestId: string; state: string; registrationIds: number[]; childIds: string[]; bindings: DeletionBinding[]; digest?: string; confirmationText?: string };
      if (!authorityId(row.id) || !data || data.schemaVersion !== 1 || !uuid(data.requestId) || !['preview','confirmed','cancelled'].includes(data.state)) throw new AuthorityConflict(t("msg.invalid_batch_job"));
      const ids = deletionSelection(data.registrationIds);
      if (JSON.stringify(ids) !== JSON.stringify(data.registrationIds) || !Array.isArray(data.childIds) || data.childIds.length !== ids.length || !data.childIds.every(authorityId) || new Set(data.childIds).size !== ids.length || !Array.isArray(data.bindings) || data.bindings.length !== ids.length) throw new AuthorityConflict(t("msg.invalid_batch_target_binding"));
      for (let index=0; index<ids.length; index++) { const b=data.bindings[index]; if (!b || b.id!==data.childIds[index] || b.registrationId!==ids[index] || !/^[a-f0-9]{64}$/.test(b.digest) || !/^[a-f0-9]{64}$/.test(b.databaseDigest)) throw new AuthorityConflict(t("msg.invalid_batch_checksum")); }
      const digest = createHash('sha256').update(JSON.stringify([1,actor,data.requestId,ids,data.bindings.map(b => [b.id,b.registrationId,b.digest,b.databaseDigest])])).digest('hex');
      const confirmationText = 'DELETE DATABASE AND ROUTER FOR REGISTRATIONS ' + ids.join(', ') + ' PERMANENTLY';
      if (data.state==='confirmed' && (data.digest!==digest || data.confirmationText!==confirmationText)) throw new AuthorityConflict(t("msg.confirmation_binding_damaged"));
      const jobs = [];
      for (const b of data.bindings) {
        const job = await authorityJob(actor,b.id,undefined,(text,values) => client.query(text,values));
        if (!job || job.registrationId!==b.registrationId || data.state==='confirmed' && !job.confirmed || data.state!=='confirmed' && job.confirmed) throw new AuthorityConflict(t("msg.child_job_changed"));
        const metadata = (await client.query('SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint AND actor_id=$2',[b.id,actor])).rows[0]?.metadata_json;
        if (job.status!=='succeeded' && (!metadata || metadata.planDigest!==b.digest || metadata.databaseDigest!==b.databaseDigest || data.state==='cancelled' && metadata.executionState!=='cancelled')) throw new AuthorityConflict(t("msg.child_plan_changed"));
        jobs.push({ ...job, status: data.state==='cancelled' ? 'cancelled' : job.status, canConfirm: false, batchOwned: true });
      }
      const confirmed = data.state==='confirmed', canConfirm = data.state==='preview' && jobs.every(job => job.status==='awaiting_confirmation' && typeof job.expiresAt==='number' && job.expiresAt>Date.now() && job.preview!==null);
      const status = data.state==='cancelled' ? 'cancelled' : jobs.every(job => job.status==='succeeded') ? 'succeeded' : !confirmed ? canConfirm ? 'awaiting_confirmation' : 'needs_review' : jobs.some(job => ['execution_pending','executing'].includes(job.status)) ? 'in_progress' : jobs.some(job => job.status==='succeeded') ? 'partial_success' : 'needs_review';
      return { data, view: { id: row.id as string, requestId: data.requestId, action: 'delete_guest' as const, registrationIds: ids, digest, confirmationText, confirmed, canConfirm, status, jobs } };
    }
    async function deletionReply(reply: import('fastify').FastifyReply, work: () => Promise<Awaited<ReturnType<typeof deletionBatch>>>, accepting = false) {
      try { const batch=await work(); if (!batch) return reply.code(404).send({ error: t("msg.no_own_deletion_batch_job_found") }); return reply.code(accepting && batch.view.status==='in_progress' ? 202 : 200).send({ executionEnabled: true, actions: ['delete_guest'], batch: batch.view }); }
      catch (error) { return reply.code(error instanceof AuthorityConflict ? 409 : 503).send(error instanceof AuthorityConflict ? { error: error.message } : cleanupUnavailable); }
    }
    scope.get<{ Querystring: unknown }>(authorityEndpoint + '/batch', async (request,reply) => {
      const actor=cleanupActor(request), input=cleanupBody(request.query,['id']) ?? cleanupBody(request.query,['requestId']);
      if (!actor || actor.startsWith('system:')) return reply.code(403).send({ error: t("msg.superadmin_unlock_required") });
      if (!input || input.id!==undefined && !authorityId(input.id) || input.requestId!==undefined && !uuid(input.requestId)) return reply.code(400).send({ error: t("msg.unique_batch_id_request_key_required") });
      const lookup=typeof input.id==='string' ? { id: input.id } : { requestId: (input.requestId as string).toLowerCase() };
      return deletionReply(reply,() => authorityTransaction(async client => { await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'); return deletionBatch(client,actor,lookup); }));
    });
    for (const phase of ['preview','confirm','cancel'] as const) scope.post<{ Body: unknown }>(authorityEndpoint + '/batch/' + phase,{ bodyLimit: 16384, config: { rateLimit: { max: 3,timeWindow: '1 minute' } } },async (request,reply) => {
      const actor=cleanupActor(request), count=(name: string) => request.raw.rawHeaders.filter((value,index) => index%2===0 && value.toLowerCase()===name).length;
      if (!actor || actor.startsWith('system:') || !allowedAction(request,phase+'-guest-deletion-batch') || count('origin')!==1 || count('x-guest-admin-action')!==1) return reply.code(403).send({ error: t("msg.same_origin_superadmin_action_required") });
      if (typeof request.headers['content-type']!=='string' || request.headers['content-type'].split(';',1)[0].trim().toLowerCase()!=='application/json') return reply.code(415).send({ error: t("msg.json_content_required") });
      const input=cleanupBody(request.body,phase==='preview' ? ['requestId','registrationIds'] : phase==='confirm' ? ['id','digest','confirmationText','confirmed'] : ['id','confirmed']);
      if (!input || (phase==='preview' ? !uuid(input.requestId) || !Array.isArray(input.registrationIds) || input.registrationIds.length<1 || input.registrationIds.length>25 || !input.registrationIds.every(registrationId) || new Set(input.registrationIds).size!==input.registrationIds.length : !authorityId(input.id) || input.confirmed!==true || phase==='confirm' && (typeof input.digest!=='string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText!=='string' || input.confirmationText.length<1 || input.confirmationText.length>2000))) return reply.code(400).send({ error: t("msg.exact_target_selection_confirmation_required") });
      return deletionReply(reply,() => authorityTransaction(async client => {
        if (phase==='preview') {
          const ids=deletionSelection(input.registrationIds), key=(input.requestId as string).toLowerCase();
          const serial=await client.query("SELECT pg_try_advisory_xact_lock(hashtext('guest-deletion-batch'),hashtext($1)) AS locked",[actor+':'+key]);
          if (serial.rows[0]?.locked!==true) throw new AuthorityConflict(t("msg.batch_request_already_in_progress"));
          const old=await deletionBatch(client,actor,{ requestId: key }); if (old) { if (JSON.stringify(old.view.registrationIds)!==JSON.stringify(ids)) throw new AuthorityConflict(t("msg.request_key_used_different_selection")); return old; }
          const bindings: DeletionBinding[]=[];
          for (const targetId of ids) {
            const hash=createHash('sha256').update(JSON.stringify([actor,key,targetId])).digest('hex'), requestKey=hash.slice(0,8)+'-'+hash.slice(8,12)+'-'+hash.slice(12,16)+'-'+hash.slice(16,20)+'-'+hash.slice(20,32);
            const id=await authorityPreview(client,actor,targetId,requestKey);
            const c=(await client.query('SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint AND actor_id=$2',[id,actor])).rows[0]?.metadata_json;
            if (!authorityId(id) || !c || c.registrationId!==targetId || c.executionState!=='awaiting_confirmation' || !/^[a-f0-9]{64}$/.test(c.planDigest) || !/^[a-f0-9]{64}$/.test(c.databaseDigest)) throw new AuthorityConflict(t("msg.child_preview_not_confirmed"));
            bindings.push({ id,registrationId: targetId,digest: c.planDigest,databaseDigest: c.databaseDigest });
          }
          const data={ schemaVersion: 1,requestId: key,state: 'preview',registrationIds: ids,childIds: bindings.map(b => b.id),bindings };
          const saved=await client.query("INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,$2,'guest_deletion_batch',$3,'success',$4::jsonb) RETURNING id::text",[actor,deletionBatchAction,key,JSON.stringify(data)]);
          if (!authorityId(saved.rows[0]?.id)) throw new AuthorityConflict(t("msg.batch_preview_not_confirmed"));
          const batch=await deletionBatch(client,actor,{ id: saved.rows[0].id }); if (!batch) throw new AuthorityConflict(t("msg.batch_status_not_confirmed")); return batch;
        }
        const batch=await deletionBatch(client,actor,{ id: input.id as string },true); if (!batch) return null;
        if (phase==='confirm' && (batch.view.digest!==input.digest || batch.view.confirmationText!==input.confirmationText)) throw new AuthorityConflict(t("msg.exact_batch_confirmation_required"));
        if (phase==='confirm' && batch.view.confirmed || phase==='cancel' && batch.data.state==='cancelled') return batch;
        if (batch.data.state!=='preview' || phase==='confirm' && !batch.view.canConfirm) throw new AuthorityConflict(t("msg.batch_preview_no_longer_approved"));
        for (const targetId of batch.view.registrationIds) { const lock=await client.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',[targetId]); if (lock.rows[0]?.locked!==true) throw new AuthorityConflict(t("msg.worker_processing_selection")); }
        await client.query('SELECT id FROM public.admin_audit_log WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',[batch.data.childIds]);
        if (phase==='cancel') {
          const changed=await client.query("UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('executionState','cancelled') WHERE id=ANY($1::bigint[]) AND actor_id=$2 AND action='guest_authoritative_deletion_preview' AND metadata_json->>'executionState'='awaiting_confirmation' RETURNING id",[batch.data.childIds,actor]);
          if (changed.rows.length!==batch.data.childIds.length) throw new AuthorityConflict(t("msg.batch_cancellation_not_confirmed"));
        } else for (const b of batch.data.bindings) {
          if (await authorityDatabaseDigest(client,b.registrationId)!==b.databaseDigest) throw new AuthorityConflict(t("msg.guest_data_changed_since_preview"));
          await authorityConfirm(client,actor,b.id,b.registrationId,b.digest,'DELETE REGISTRATION '+b.registrationId+' PERMANENTLY');
        }
        const saved=await client.query("UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state',$3::text,'digest',$4::text,'confirmationText',$5::text) WHERE id=$1::bigint AND actor_id=$2 AND action=$6 AND metadata_json->>'state'='preview' RETURNING id",[batch.view.id,actor,phase==='cancel' ? 'cancelled' : 'confirmed',batch.view.digest,batch.view.confirmationText,deletionBatchAction]);
        if (saved.rows.length!==1) throw new AuthorityConflict(t("msg.batch_confirmation_not_confirmed"));
        const result=await deletionBatch(client,actor,{ id: batch.view.id }); if (!result) throw new AuthorityConflict(t("msg.batch_status_not_confirmed")); return result;
      }),phase==='confirm');
    });
    scope.get<{ Querystring: { id?: string; requestId?: string } }>(authorityEndpoint, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || actor.startsWith("system:")) return reply.code(403).send({ error: t("msg.superadmin_unlock_required") });
      const { id, requestId } = request.query;
      if (id !== undefined && !authorityId(id) || requestId !== undefined && !uuid(requestId) || id && requestId) {
        return reply.code(400).send({ error: t("msg.unique_job_id_preview_request_key") });
      }
      try { return { job: await authorityJob(actor, id, requestId) }; }
      catch { return reply.code(503).send(cleanupUnavailable); }
    });
    async function authorityPreview(client: PoolClient, actor: string, targetId: number, requestId: string): Promise<string> {
          const serial = await client.query("SELECT pg_try_advisory_xact_lock(hashtext('guest-deletion-preview'),hashtext($1)) AS locked", [actor + ":" + requestId]);
          if (!serial.rows[0]?.locked) throw new AuthorityConflict(t("msg.preview_request_already_in_progress_load"));
          const old = await client.query(`SELECT id::text,target_id FROM public.admin_audit_log WHERE actor_type='authentik_user'
            AND actor_id=$1 AND action IN ('guest_authoritative_deletion_preview','guest_authoritative_deletion_confirmed')
            AND metadata_json->>'requestId'=$2 ORDER BY id DESC LIMIT 1`, [actor, requestId]);
          if (old.rows[0]) {
            if (old.rows[0].target_id !== String(targetId)) throw new AuthorityConflict(t("msg.request_key_already_used_another_registration"));
            return old.rows[0].id as string;
          }
          const owner = await authorityOwner(client, targetId);
          const latest = await client.query(`SELECT status,result_json FROM public.router_reconciliation_jobs
            ORDER BY (status IN ('pending','running')) DESC,requested_at DESC,id DESC LIMIT 1`);
          const snapshot = latest.rows[0]?.result_json, at = Date.now();
          if (latest.rows[0]?.status !== 'succeeded' || !snapshot || !Number.isSafeInteger(snapshot.checkedAt) ||
              snapshot.checkedAt > at || at-snapshot.checkedAt > 120000 || !snapshot.report ||
              !Array.isArray(snapshot.report.rows) || !Array.isArray(snapshot.report.orphans)) {
            throw new AuthorityConflict(t("msg.first_run_successful_read_only_router"));
          }
          const devices = await client.query("SELECT id FROM public.registration_devices WHERE registration_id=$1 ORDER BY id", [targetId]);
          const deviceIds: number[] = devices.rows.map(row => row.id);
          if (deviceIds.length > 1000) throw new AuthorityConflict(t("msg.registration_exceeds_limited_takeover_size"));
          const entries: RouterSnapshot = { users: [], sessions: [], cookies: [] };
          const kinds = ["users", "sessions", "cookies"] as const;
          const own = new RegExp("^guest-" + targetId + "-([1-9][0-9]*)-[a-f0-9]{8}$");
          for (const row of [...snapshot.report.rows, ...snapshot.report.orphans]) {
            for (const kind of kinds) {
              if (!Array.isArray(row[kind])) throw new AuthorityConflict(t("msg.reconciliation_does_not_contain_complete_router"));
              for (const entry of row[kind]) {
                if (!entry || typeof entry.username !== 'string') throw new AuthorityConflict(t("msg.reconciliation_contains_invalid_router_identities"));
                const match = own.exec(entry.username);
                if (!match) continue;
                if (Number(match[1]) > 2147483647 || typeof entry.id !== 'string' || /^\*0+$/.test(entry.id)) throw new AuthorityConflict(t("msg.protected_invalid_router_identity_no_takeover"));
                const existing = entries[kind].find(value => value.id === entry.id);
                if (existing && existing.username !== entry.username) throw new AuthorityConflict(t("msg.ambiguous_router_identity_no_takeover_offered"));
                if (!existing) entries[kind].push({ id: entry.id, username: entry.username });
              }
            }
          }
          compareRouterState([], entries);
          if (kinds.reduce((n, kind) => n + entries[kind].length, 0) > 100 ||
              new Set(entries.users.map(entry => entry.username)).size !== entries.users.length) throw new AuthorityConflict(t("msg.ambiguous_too_extensive_router_cleanup_technical"));
          const createdAt = snapshot.checkedAt, expiresAt = createdAt + 120000;
          const canonical = [1, targetId, owner.operation_id, actor, createdAt, expiresAt, deviceIds,
            ...kinds.map(kind => entries[kind].map(entry => JSON.stringify([entry.id, entry.username])).sort())];
          const planDigest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
          const inserted = await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
            VALUES('authentik_user',$1,'guest_authoritative_deletion_preview','registration',$2,'success',$3::jsonb) RETURNING id::text`,
            [actor, String(targetId), JSON.stringify({ requestId, registrationId: targetId, operationId: owner.operation_id,
              operationVersion: owner.operation_version, requiresTakeover: !owner.new_operation, scope: 'registration_and_router', executionState: 'awaiting_confirmation',
              createdAt, expiresAt, deviceIds, entries, planDigest, databaseDigest: await authorityDatabaseDigest(client,targetId) })]);
          return inserted.rows[0].id as string;
    }
    scope.post<{ Body: unknown }>(authorityEndpoint + "/preview", {
      bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || actor.startsWith("system:") || !allowedAction(request, "preview-guest-deletion-takeover")) return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required_2") });
      const body = cleanupBody(request.body, ["requestId", "registrationId"]);
      if (!body || !uuid(body.requestId) || !registrationId(body.registrationId)) return reply.code(400).send({ error: t("msg.registration_id_preview_request_key_required") });
      const targetId = body.registrationId, requestId = body.requestId;
      try {
        const id = await authorityTransaction(client => authorityPreview(client,actor,targetId,requestId));
        return reply.code(202).send({ job: await authorityJob(actor, id) });
      } catch (error) {
        return reply.code(error instanceof AuthorityConflict ? 409 : 503).send(error instanceof AuthorityConflict ? { error: error.message } : cleanupUnavailable);
      }
    });
    async function authorityConfirm(client: PoolClient, actor: string, id: string, targetId: number, digest: string, confirmationText: string): Promise<void> {
          const planned = await client.query("SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND target_type='registration' AND target_id=$3::text", [id, actor, targetId]);
          if (!planned.rows[0]) throw new AuthorityConflict(t("msg.preview_not_available_person_registration"));
          const owner = await authorityOwner(client, targetId, planned.rows[0].metadata_json?.operationId);
          const selected = await client.query(`SELECT action,metadata_json FROM public.admin_audit_log
            WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND target_type='registration'
              AND target_id=$3::text FOR UPDATE`, [id, actor, targetId]);
          const row = selected.rows[0], data = row?.metadata_json;
          if (!row || data?.planDigest !== digest) throw new AuthorityConflict(t("msg.preview_changed_not_available_new_preview"));
          if (data?.databaseDigest !== undefined && data.databaseDigest !== await authorityDatabaseDigest(client,targetId)) throw new AuthorityConflict(t("msg.guest_data_changed_since_preview"));
          if (row.action === 'guest_authoritative_deletion_confirmed') return;
          if (row.action !== 'guest_authoritative_deletion_preview' || data.executionState !== 'awaiting_confirmation' ||
              data.scope !== 'registration_and_router' || data.expiresAt <= Date.now() || data.operationId !== owner.operation_id ||
              data.operationVersion !== owner.operation_version) throw new AuthorityConflict(t("msg.preview_expired_previous_job_changed_reconcile"));
          const devices = await client.query("SELECT id FROM public.registration_devices WHERE registration_id=$1 ORDER BY id", [targetId]);
          if (JSON.stringify(devices.rows.map(row => row.id)) !== JSON.stringify(data.deviceIds)) throw new AuthorityConflict(t("msg.device_inventory_changed_new_preview_required"));
          if (owner.new_operation) {
            await client.query(`INSERT INTO public.guest_access_operations(id,registration_id,requested_by,idempotency_key,operation_type)
              VALUES($1,$2,$3,$4,'delete_guest')`, [owner.operation_id, targetId, actor, "authoritative:" + id]);
            await client.query(`INSERT INTO public.guest_access_operation_targets(operation_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id)
              SELECT $1,id,device_id,mikrotik_username,mikrotik_user_id FROM public.hotspot_logins WHERE registration_id=$2`, [owner.operation_id, targetId]);
          }
          await client.query(`UPDATE public.registrations SET access_revoked_at=COALESCE(access_revoked_at,clock_timestamp()),
            access_revocation_operation_id=$2,status='cancelled',updated_at=clock_timestamp() WHERE id=$1`, [targetId, owner.operation_id]);
          await client.query(`UPDATE public.email_otps SET consumed=true,consumed_at=clock_timestamp()
            WHERE registration_id=$1 AND consumed=false`, [targetId]);
          await client.query(`UPDATE public.qr_pairing_sessions SET status='cancelled',updated_at=clock_timestamp()
            WHERE claimed_registration_id=$1 AND status='claimed'`, [targetId]);
          await client.query(`UPDATE public.sms_otp_challenges SET status='cancelled',updated_at=clock_timestamp()
            WHERE registration_id=$1 AND status='pending'`, [targetId]);
          await client.query(`UPDATE public.admin_audit_log SET action='guest_authoritative_deletion_confirmed',
            metadata_json=metadata_json||jsonb_build_object('executionState','execution_pending','confirmationText',$2::text)
            WHERE id=$1::bigint`, [id, confirmationText]);
          await client.query(`UPDATE public.guest_access_operations SET operation_type='delete_guest',status='pending',requested_by=$2,
            idempotency_key=$3,claim_token=NULL,lease_until=NULL,next_attempt_at=NULL,completed_at=NULL,last_error_code=NULL,
            updated_at=clock_timestamp() WHERE id=$1`, [owner.operation_id, actor, "authoritative:" + id]);
    }
    scope.post<{ Body: unknown }>(authorityEndpoint + "/confirm", {
      bodyLimit: 2048, config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
    }, async (request, reply) => {
      const actor = cleanupActor(request);
      if (!actor || actor.startsWith("system:") || !allowedAction(request, "confirm-guest-deletion-takeover")) return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required_2") });
      const body = cleanupBody(request.body, ["id", "registrationId", "digest", "confirmationText", "confirmed"]);
      if (!body || !authorityId(body.id) || !registrationId(body.registrationId) || body.confirmed !== true ||
          typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest) ||
          body.confirmationText !== "DELETE REGISTRATION " + body.registrationId + " PERMANENTLY") return reply.code(400).send({ error: t("msg.exact_confirmation_entire_registration_its_preview") });
      const id = body.id, targetId = body.registrationId, digest = body.digest, confirmationText = body.confirmationText;
      try {
        const batchOwner = await cleanupQuery("SELECT 1 FROM public.admin_audit_log WHERE action='guest_authoritative_deletion_batch_preview' AND target_type='guest_deletion_batch' AND metadata_json->'childIds' @> jsonb_build_array($1::text) LIMIT 1",[id]);
        if (batchOwner.rows.length) throw new AuthorityConflict(t("msg.job_belongs_batch_action_confirm_only"));
        const previous = await authorityJob(actor, id);
        if (!previous || previous.registrationId !== targetId) throw new AuthorityConflict(t("msg.preview_not_available_person_registration"));
        if (previous.status === 'succeeded' || previous.confirmed && previous.digest === digest) return { job: previous };
        await authorityTransaction(client => authorityConfirm(client,actor,id,targetId,digest,confirmationText));
        return reply.code(202).send({ job: await authorityJob(actor, id) });
      } catch (error) {
        return reply.code(error instanceof AuthorityConflict ? 409 : 503).send(error instanceof AuthorityConflict ? { error: error.message } : cleanupUnavailable);
      }
    });
  });
}
