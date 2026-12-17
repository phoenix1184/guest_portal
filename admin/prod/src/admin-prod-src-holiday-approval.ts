import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool } from './admin-prod-src-db.js';
import { getRequestActor } from './admin-prod-src-actor.js';
import { t } from "./admin-prod-src-i18n.js";

/**
 * Approval of a self-service 30-day request ("holiday guest").
 *
 * Guests may request 30 days during registration but always start with 24 hours. An
 * administrator approves or rejects the request here. Approval never changes the router
 * directly; it reuses the existing, verified workers of the guest portal:
 *   before_activation  no device activated yet: the registration becomes a holiday guest,
 *                      the first activation then creates 30-day holiday accounts
 *   extend             access still running: extension of kind 'holiday_approval'
 *                      (new deadline = access start + 30 days, router profile 'holiday')
 *   reactivate         access expired and cleaned up automatically, request at most 7 days old:
 *                      reactivation in mode 'holiday_approval' until access start + 30 days
 */
import { HOLIDAY_HOURS, holidayApprovalPlan } from "./admin-prod-src-holiday-plan.js";
export { HOLIDAY_HOURS, holidayApprovalPlan };
export const HOLIDAY_PROFILE = 'holiday';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;


const stateQuery = `SELECT r.id,r.status,r.access_revoked_at,r.access_revocation_operation_id,r.is_holiday_guest,
  r.holiday_requested_at,r.holiday_decision,r.holiday_decided_at,r.holiday_decided_by,
  o.operation_type AS cleanup_type,o.status AS cleanup_status,o.requested_by AS cleanup_actor,
  o.completed_at AS cleanup_completed_at,clock_timestamp() AS checked_at,
  GREATEST(r.expires_at,(SELECT MAX(h.ends_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id)) AS deadline,
  (SELECT MIN(h.starts_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id) AS access_start,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id) AS has_prior_access,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.active=true
    AND h.ends_at>clock_timestamp()) AS has_active_access,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.active=true) AS has_active_login
  FROM public.registrations r
  LEFT JOIN public.guest_access_operations o ON o.id=r.access_revocation_operation_id AND o.registration_id=r.id`;

function failure(message: string, statusCode = 409): Error {
  return Object.assign(new Error(message), { statusCode });
}
function parseId(value: string): number | null {
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}
const time = (value: unknown): number => value == null ? NaN : new Date(value as string).getTime();


async function openOperation(client: { query: typeof pool.query }, registrationId: number): Promise<boolean> {
  const open = await client.query(`SELECT 1 FROM public.guest_access_extensions WHERE registration_id=$1
      AND status IN ('pending','retry_pending','needs_review')
    UNION ALL SELECT 1 FROM public.guest_access_reactivations WHERE registration_id=$1
      AND status IN ('pending','retry_pending','needs_review')
    UNION ALL SELECT 1 FROM public.guest_activation_operations WHERE registration_id=$1
      AND status NOT IN ('succeeded','cancelled')
    UNION ALL SELECT 1 FROM public.guest_access_operations WHERE registration_id=$1
      AND status NOT IN ('succeeded','cancelled') LIMIT 1`, [registrationId]);
  return (open.rowCount ?? 0) > 0;
}

export async function approveHolidayRequest(input: {
  registrationId: number; actor: string; idempotencyKey: string; expectedMode: string;
}) {
  if (!uuid.test(input.idempotencyKey) || !input.actor.trim() || input.actor.length > 256 ||
      !['before_activation', 'extend', 'reactivate'].includes(input.expectedMode)) {
    throw failure(t("msg.holiday_invalid_request"), 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [input.registrationId]);
    const reused = await client.query(`SELECT id,registration_id,'extend' AS mode,status,new_expires_at
        FROM public.guest_access_extensions WHERE requested_by=$1 AND idempotency_key=$2::uuid AND kind='holiday_approval'
      UNION ALL SELECT id,registration_id,'reactivate',status,new_expires_at
        FROM public.guest_access_reactivations WHERE requested_by=$1 AND idempotency_key=$2::uuid AND reactivation_mode='holiday_approval'`,
      [input.actor, input.idempotencyKey]);
    if (reused.rowCount) {
      const previous = reused.rows[0];
      if (previous.registration_id !== input.registrationId || previous.mode !== input.expectedMode) {
        throw failure(t("msg.request_key_already_used_another_action"));
      }
      await client.query('COMMIT');
      return previous;
    }
    const selected = await client.query(stateQuery + ' WHERE r.id=$1 FOR UPDATE OF r', [input.registrationId]);
    const row = selected.rows[0];
    if (!row) throw failure(t("msg.registration_not_found"), 404);
    const plan = holidayApprovalPlan(row, time(row.checked_at));
    if (!plan.mode) throw failure(t("msg.holiday_not_possible"));
    if (plan.mode !== input.expectedMode) throw failure(t("msg.holiday_state_changed"));
    if (await openOperation(client, input.registrationId)) throw failure(t("msg.access_action_already_pending_guest"));

    if (plan.mode === 'before_activation') {
      const updated = await client.query(`UPDATE public.registrations SET is_holiday_guest=true,access_duration_hours=$3,
          holiday_decision='approved',holiday_decided_at=now(),holiday_decided_by=$2,updated_at=now()
        WHERE id=$1 AND holiday_requested_at IS NOT NULL AND holiday_decision IS NULL
          AND NOT EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=$1) RETURNING id`,
        [input.registrationId, input.actor, HOLIDAY_HOURS]);
      if (updated.rowCount !== 1) throw failure(t("msg.holiday_state_changed"));
      await audit(client, input.actor, 'guest_holiday_approved', input.registrationId, { mode: plan.mode });
      await client.query('COMMIT');
      return { registration_id: input.registrationId, mode: plan.mode, status: 'succeeded', new_expires_at: null };
    }

    const id = randomUUID();
    if (plan.mode === 'extend') {
      const logins = await client.query(`SELECT id,device_id,mikrotik_username,mikrotik_user_id,ends_at
        FROM public.hotspot_logins WHERE registration_id=$1 AND active=true AND ends_at>clock_timestamp()
        ORDER BY id FOR UPDATE`, [input.registrationId]);
      if (!logins.rowCount) throw failure(t("msg.no_valid_device_access_available"));
      for (const login of logins.rows) {
        if (!Number.isSafeInteger(login.device_id) || login.device_id < 1 ||
            typeof login.mikrotik_user_id !== 'string' || !/^\*[a-fA-F0-9]+$/.test(login.mikrotik_user_id) ||
            login.mikrotik_user_id === '*0' || typeof login.mikrotik_username !== 'string' ||
            !new RegExp(`^guest-${input.registrationId}-${login.device_id}-[a-f0-9]{8}$`).test(login.mikrotik_username)) {
          throw failure(t("msg.router_assignment_device_must_checked_first"));
        }
      }
      const operation = await client.query(`INSERT INTO public.guest_access_extensions
          (id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at,kind)
        VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz+$5::int*interval '1 hour','holiday_approval')
        RETURNING id,registration_id,status,new_expires_at`,
        [id, input.registrationId, input.actor, input.idempotencyKey, plan.durationHours, row.deadline]);
      for (const login of logins.rows) {
        await client.query(`INSERT INTO public.guest_access_extension_targets
            (extension_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id,previous_ends_at,new_ends_at)
          VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz+$7::int*interval '1 hour')`,
          [id, login.id, login.device_id, login.mikrotik_username, login.mikrotik_user_id, login.ends_at, plan.durationHours]);
      }
      await audit(client, input.actor, 'guest_holiday_approval_requested', input.registrationId,
        { mode: plan.mode, extensionId: id, durationHours: plan.durationHours, newExpiresAt: operation.rows[0].new_expires_at });
      await client.query('COMMIT');
      return { ...operation.rows[0], mode: plan.mode };
    }

    // reactivate
    const targets = await client.query(`SELECT DISTINCT ON (h.device_id) h.id,h.device_id,h.mikrotik_username,
        h.mikrotik_user_id,d.client_mac FROM public.hotspot_logins h
      JOIN public.registration_devices d ON d.id=h.device_id AND d.registration_id=h.registration_id
      WHERE h.registration_id=$1 AND h.active=false AND d.status='cancelled' ORDER BY h.device_id,h.id DESC`,
      [input.registrationId]);
    if (!targets.rowCount) throw failure(t("msg.no_previously_activated_devices_available_restoring"));
    for (const target of targets.rows) {
      if (!Number.isSafeInteger(target.device_id) || target.device_id < 1 ||
          !new RegExp(`^guest-${input.registrationId}-${target.device_id}-[a-f0-9]{8}$`).test(target.mikrotik_username) ||
          typeof target.client_mac !== 'string' || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(target.client_mac) ||
          target.mikrotik_user_id !== null && (typeof target.mikrotik_user_id !== 'string' ||
            !/^\*[a-fA-F0-9]+$/.test(target.mikrotik_user_id) || target.mikrotik_user_id === '*0')) {
        throw failure(t("msg.earlier_device_router_assignment_must_checked"));
      }
    }
    const operation = await client.query(`INSERT INTO public.guest_access_reactivations
        (id,registration_id,revocation_operation_id,requested_by,idempotency_key,duration_hours,previous_expires_at,
         starts_at,new_expires_at,reactivation_mode)
      VALUES($1,$2,$3,$4,$5,NULL,$6::timestamptz,$7::timestamptz,$8::timestamptz,'holiday_approval')
      RETURNING id,registration_id,status,starts_at,new_expires_at`,
      [id, input.registrationId, row.access_revocation_operation_id, input.actor, input.idempotencyKey,
        row.deadline, row.checked_at, plan.newExpiresAt]);
    for (const target of targets.rows) {
      await client.query(`INSERT INTO public.guest_access_reactivation_targets
          (reactivation_id,device_id,hotspot_login_id,previous_mikrotik_username,previous_mikrotik_user_id,mikrotik_username,profile)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [id, target.device_id, target.id, target.mikrotik_username, target.mikrotik_user_id,
          `guest-${input.registrationId}-${target.device_id}-${id.slice(0, 8)}`, HOLIDAY_PROFILE]);
    }
    await audit(client, input.actor, 'guest_holiday_approval_requested', input.registrationId,
      { mode: plan.mode, reactivationId: id, newExpiresAt: operation.rows[0].new_expires_at, devices: targets.rowCount });
    await client.query('COMMIT');
    return { ...operation.rows[0], mode: plan.mode };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as { code?: string }).code === '23505') throw failure(t("msg.concurrent_access_action_already_exists_refresh"));
    throw error;
  } finally {
    client.release();
  }
}

export async function rejectHolidayRequest(input: { registrationId: number; actor: string }) {
  if (!input.actor.trim() || input.actor.length > 256) throw failure(t("msg.holiday_invalid_request"), 400);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [input.registrationId]);
    const updated = await client.query(`UPDATE public.registrations SET holiday_decision='rejected',
        holiday_decided_at=now(),holiday_decided_by=$2,updated_at=now()
      WHERE id=$1 AND holiday_requested_at IS NOT NULL AND holiday_decision IS NULL AND is_holiday_guest=false
        AND NOT EXISTS(SELECT 1 FROM public.guest_access_extensions e WHERE e.registration_id=$1
          AND e.kind='holiday_approval' AND e.status IN ('pending','retry_pending','needs_review'))
        AND NOT EXISTS(SELECT 1 FROM public.guest_access_reactivations x WHERE x.registration_id=$1
          AND x.reactivation_mode='holiday_approval' AND x.status IN ('pending','retry_pending','needs_review'))
      RETURNING id,holiday_decision,holiday_decided_at`, [input.registrationId, input.actor]);
    if (updated.rowCount !== 1) throw failure(t("msg.holiday_not_possible"));
    await audit(client, input.actor, 'guest_holiday_rejected', input.registrationId, {});
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function audit(client: { query: typeof pool.query }, actor: string, action: string, registrationId: number,
  metadata: Record<string, unknown>): Promise<void> {
  await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
    VALUES('authentik_user',$1,$2,'registration',$3,'success',$4::jsonb)`,
    [actor, action, String(registrationId), JSON.stringify(metadata)]);
}

function checkAction(request: { headers: Record<string, unknown> }, action: string): boolean {
  return isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), action);
}

export function registerHolidayApprovalRoutes(app: FastifyInstance): void {
  app.get<{ Params: { registrationId: string } }>('/api/registrations/:registrationId/holiday-approval',
    async (request, reply) => {
      const id = parseId(request.params.registrationId);
      if (!id) return reply.code(400).send({ error: t("msg.invalid_registration") });
      const selected = await pool.query(stateQuery + ' WHERE r.id=$1', [id]);
      const row = selected.rows[0];
      if (!row) return reply.code(404).send({ error: t("msg.registration_not_found") });
      const plan = holidayApprovalPlan(row, time(row.checked_at));
      const operation = await pool.query(`SELECT row_to_json(o) AS operation FROM (
          SELECT id,'extend' AS mode,status,new_expires_at,last_error_code,requested_at FROM public.guest_access_extensions
            WHERE registration_id=$1 AND kind='holiday_approval'
          UNION ALL SELECT id,'reactivate',status,new_expires_at,last_error_code,requested_at FROM public.guest_access_reactivations
            WHERE registration_id=$1 AND reactivation_mode='holiday_approval'
          ORDER BY requested_at DESC LIMIT 1) o`, [id]);
      return {
        registration_id: id,
        requested_at: row.holiday_requested_at,
        decision: row.holiday_decision,
        decided_at: row.holiday_decided_at,
        decided_by: row.holiday_decided_by,
        is_holiday_guest: row.is_holiday_guest,
        expires_at: row.deadline,
        mode: plan.mode,
        reason: plan.mode ? null : plan.reason,
        new_expires_at: plan.mode ? plan.newExpiresAt : null,
        operation: operation.rows[0]?.operation ?? null
      };
    });

  app.post<{ Params: { registrationId: string }; Body: { confirmed?: unknown; idempotencyKey?: unknown; expectedMode?: unknown } }>(
    '/api/registrations/:registrationId/holiday-approval',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
      const id = parseId(request.params.registrationId);
      const actor = getRequestActor(request.headers);
      if (!actor.subject || actor.subject.length > 256) return reply.code(403).send({ error: t("msg.authenticated_administration_required") });
      if (!checkAction(request, 'approve-holiday')) return reply.code(403).send({ error: t("msg.invalid_origin_admin_action") });
      const body = request.body;
      if (!id || body?.confirmed !== true || typeof body.idempotencyKey !== 'string' || typeof body.expectedMode !== 'string') {
        return reply.code(400).send({ error: t("msg.holiday_invalid_request") });
      }
      try {
        const result = await approveHolidayRequest({ registrationId: id, actor: actor.subject,
          idempotencyKey: body.idempotencyKey, expectedMode: body.expectedMode });
        return reply.code(result.status === 'succeeded' ? 200 : 202).send(result);
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 400 || statusCode === 404 || statusCode === 409) return reply.code(statusCode).send({ error: (error as Error).message });
        throw error;
      }
    });

  app.post<{ Params: { registrationId: string }; Body: { confirmed?: unknown } }>(
    '/api/registrations/:registrationId/holiday-rejection',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
      const id = parseId(request.params.registrationId);
      const actor = getRequestActor(request.headers);
      if (!actor.subject || actor.subject.length > 256) return reply.code(403).send({ error: t("msg.authenticated_administration_required") });
      if (!checkAction(request, 'reject-holiday')) return reply.code(403).send({ error: t("msg.invalid_origin_admin_action") });
      if (!id || request.body?.confirmed !== true) return reply.code(400).send({ error: t("msg.holiday_invalid_request") });
      try {
        return reply.send(await rejectHolidayRequest({ registrationId: id, actor: actor.subject }));
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 400 || statusCode === 409) return reply.code(statusCode).send({ error: (error as Error).message });
        throw error;
      }
    });
}

/**
 * Compact approval page for the Gotify link (/holiday/<registrationId>): guest summary plus
 * "approve" and "reject". Same protection as the admin UI (authentication guard, CSP script-src 'self');
 * the buttons call the approval API above, which re-checks the state.
 */
export async function holidayApprovalPageBody(registrationId: number,
  helpers: { escapeHtml(value: string): string }): Promise<string | null> {
  const selected = await pool.query(`SELECT r.id,r.full_name,r.email,r.phone,r.registration_method,r.holiday_requested_at
    FROM public.registrations r WHERE r.id=$1`, [registrationId]);
  const row = selected.rows[0];
  if (!row) return null;
  const e = helpers.escapeHtml;
  const contact = [row.email, row.phone].filter((value: unknown) => typeof value === 'string' && value.trim()).join(' · ');
  const method = ({ email: t("html.holiday_page_method_email"), sms: t("html.holiday_page_method_sms"),
    qr: t("html.holiday_page_method_qr") } as Record<string, string>)[row.registration_method] ?? e(String(row.registration_method ?? ''));
  return `
<section class="card holiday-approval-page" data-holiday-page data-registration-id="${registrationId}">
  <div class="card-header"><h2>${t("html.holiday_page_title")}</h2></div>
  <div class="card-content">
    <dl class="detail-list">
      <div class="detail"><dt>${t("html.holiday_page_guest")}</dt><dd>${e(row.full_name?.trim() || t("html.holiday_page_no_name"))} · #${registrationId}</dd></div>
      <div class="detail"><dt>${t("html.holiday_page_contact")}</dt><dd>${e(contact || '—')}</dd></div>
      <div class="detail"><dt>${t("html.holiday_page_method")}</dt><dd>${method}</dd></div>
      <div class="detail"><dt>${t("html.holiday_page_requested")}</dt><dd data-holiday-page-requested>—</dd></div>
      <div class="detail"><dt>${t("html.holiday_page_new_end")}</dt><dd data-holiday-page-end>—</dd></div>
    </dl>
    <p data-holiday-page-hint></p>
    <div class="button-row">
      <button type="button" class="primary-button" data-holiday-page-approve disabled>${t("html.holiday_approve")}</button>
      <button type="button" class="secondary-button" data-holiday-page-reject disabled>${t("html.holiday_reject")}</button>
    </div>
    <p class="message" data-holiday-page-message role="status" aria-live="polite">${t("html.holiday_page_loading")}</p>
    <p><a href="/?registration=${registrationId}">${t("html.holiday_page_open_history")}</a></p>
  </div>
</section>
<script src="/admin-holiday.js"></script>`;
}

/** Browser code of the approval page, served as /admin-holiday.js (reads the id from the page). */
export function holidayApprovalBrowserScript(prelude: string): string {
  return `(() => {
${prelude}
  const root = document.querySelector("[data-holiday-page]");
  const id = Number(root.dataset.registrationId);
  const approve = root.querySelector("[data-holiday-page-approve]");
  const reject = root.querySelector("[data-holiday-page-reject]");
  const message = root.querySelector("[data-holiday-page-message]");
  const hint = root.querySelector("[data-holiday-page-hint]");
  const formatDate = value => value ? new Intl.DateTimeFormat(uiLocale, { dateStyle: "short", timeStyle: "short" }).format(new Date(value)) : "—";
  let state = null, busy = false, request = null, timer = null;
  const reasons = {
    not_requested: M("holiday_not_possible_not_requested"), decided: M("holiday_not_possible_decided"),
    already_holiday: M("holiday_not_possible_already_holiday"), request_expired: M("holiday_not_possible_request_expired"),
    already_longer: M("holiday_not_possible_already_longer")
  };
  function render() {
    const operation = state?.operation;
    const open = !!operation && ["pending", "retry_pending", "needs_review"].includes(operation.status);
    const decidable = !!state && !!state.requested_at && !state.decision && !state.is_holiday_guest && !open;
    approve.disabled = busy || !decidable || !state.mode;
    reject.disabled = busy || !decidable;
    approve.setAttribute("aria-busy", String(busy));
    root.querySelector("[data-holiday-page-requested]").textContent = formatDate(state?.requested_at);
    root.querySelector("[data-holiday-page-end]").textContent = state?.mode === "before_activation"
      ? M("holiday_preview_before_activation") : formatDate(state?.new_expires_at || operation?.new_expires_at);
    hint.textContent = decidable && state.mode ? M("holiday_decide_hint") : "";
    if (busy) return;
    const labels = { pending: M("holiday_operation_pending"), retry_pending: M("holiday_operation_retry"),
      needs_review: M("holiday_operation_review"), cancelled: M("holiday_operation_cancelled") };
    message.textContent = !state ? M("holiday_status_not_available")
      : state.decision === "approved" || state.is_holiday_guest ? M("holiday_approved") + (state.decided_by ? " · " + state.decided_by : "")
      : state.decision === "rejected" ? M("holiday_rejected") + (state.decided_by ? " · " + state.decided_by : "")
      : operation && labels[operation.status] ? labels[operation.status]
      : state.mode ? ""
      : reasons[state.reason] || M("holiday_not_possible_access_not_available");
    // follow a running router update until it is confirmed
    const waiting = operation && ["pending", "retry_pending"].includes(operation.status);
    if (waiting && !timer) timer = window.setInterval(load, 3000);
    if (!waiting && timer) { window.clearInterval(timer); timer = null; }
  }
  async function load() {
    try {
      const response = await fetch("/api/registrations/" + id + "/holiday-approval", { cache: "no-store" });
      if (!response.ok) throw new Error();
      state = await response.json();
    } catch { state = null; }
    render();
  }
  async function decide(kind) {
    if (!state || busy) return;
    const yes = kind === "approve";
    if (yes) request = request || { confirmed: true, expectedMode: state.mode, idempotencyKey: crypto.randomUUID() };
    const body = yes ? request : { confirmed: true };
    busy = true; render();
    message.textContent = yes ? M("holiday_approving") : M("holiday_rejecting");
    try {
      const response = await fetch("/api/registrations/" + id + (yes ? "/holiday-approval" : "/holiday-rejection"), {
        method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Guest-Admin-Action": yes ? "approve-holiday" : "reject-holiday" },
        body: JSON.stringify(body)
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) request = null;
        throw new Error(result.error || M("holiday_request_failed"));
      }
      request = null;
      busy = false; await load();
    } catch (error) {
      busy = false; render();
      message.textContent = error instanceof Error && error.message ? error.message : M("holiday_request_failed");
    }
  }
  approve.addEventListener("click", () => void decide("approve"));
  reject.addEventListener("click", () => void decide("reject"));
  void load();
})();
`;
}
