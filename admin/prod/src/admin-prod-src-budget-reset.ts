import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { getRequestActor } from "./admin-prod-src-actor.js";
import { t } from "./admin-prod-src-i18n.js";

export const BUDGET_RESET_ACTION = "reset-guest-budgets";

/**
 * Superadmin action: clears the OTP/send/pairing counters of all guests (audit F1: a drained shared
 * budget blocks every guest). The counters refill immediately; the keys are HMACs, so single
 * budgets cannot be picked out.
 */
export function registerBudgetResetRoute(scope: FastifyInstance, options: {
  pool: Pick<Pool, "connect">; authorize: (request: FastifyRequest) => boolean;
}): void {
  scope.post<{ Body: unknown }>("/api/maintenance/guest-budgets/reset", {
    bodyLimit: 1024,
    config: { rateLimit: { max: 3, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const actor = getRequestActor(request.headers);
    if (!options.authorize(request) || !authenticated(actor) || !actor.subject || actor.subject.length > 256 ||
        !isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), BUDGET_RESET_ACTION)) {
      return reply.code(403).send({ error: t("msg.unlocked_same_origin_superadmin_action_required") });
    }
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !("confirmed" in body) || body.confirmed !== true) {
      return reply.code(400).send({ error: t("msg.explicit_confirmation_required") });
    }
    try {
      const client = await options.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '10s'");
        const email = await client.query("DELETE FROM public.email_otp_security_budgets");
        const sms = await client.query("DELETE FROM public.sms_otp_security_budgets");
        await client.query("COMMIT");
        const cleared = { email: email.rowCount ?? 0, sms: sms.rowCount ?? 0 };
        request.log.warn({ component: "admin_maintenance", event: "admin_guest_budgets_reset",
          actor: actor.subject, requestId: request.id, outcome: "succeeded", ...cleared },
          "Guest security budgets reset by administrator");
        return { cleared };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } catch {
      return reply.code(503).send({ error: t("msg.budget_reset_failed") });
    }
  });
}
