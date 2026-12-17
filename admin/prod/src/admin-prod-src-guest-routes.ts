import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import type { FastifyInstance } from "fastify";
import QRCode from "qrcode";
import { getRequestActor } from "./admin-prod-src-actor.js";
import { config } from "./admin-prod-src-config.js";
import { getGuestAccessOperation, requestGuestAccessRevocation } from "./admin-prod-src-guest-access-operations.js";
import { escapeHtml } from "./admin-prod-src-html.js";
import { t } from "./admin-prod-src-i18n.js";
import {
  getLatestLifecycle,
  getLifecycleByTokenId,
  issueQr,
  listQrLifecycle,
  updateQrHostGuestName,
  updateRegistrationName,
  type QrHistoryFilter
} from "./admin-prod-src-qr-service.js";
import {
  parseAccessType,
  parseOptionalHostGuestName,
  parsePositiveInteger,
  parseRegistrationMethod,
  parseTokenStatus
} from "./admin-prod-src-request-parsing.js";

export function registerGuestRoutes(app: FastifyInstance): void {
  app.get<{ Params: { accessType?: string } }>(
    "/api/lifecycle/:accessType",
    async (request, reply) => {
      const accessType = parseAccessType(request.params.accessType);

      if (!accessType) {
        return reply.status(404).send({ error: "Unknown access type." });
      }

      const lifecycle = await getLatestLifecycle(accessType);
      return reply.send(lifecycle);
    }
  );

  app.get<{
    Querystring: {
      q?: string;
      method?: string;
      accessType?: string;
      status?: string;
      limit?: string;
    };
  }>("/api/history", async (request, reply) => {
    const accessType = request.query.accessType
      ? parseAccessType(request.query.accessType)
      : undefined;

    if (request.query.accessType && !accessType) {
      return reply.status(400).send({ error: "Invalid access type." });
    }

    const status = request.query.status
      ? parseTokenStatus(request.query.status)
      : undefined;

    if (request.query.status && !status) {
      return reply.status(400).send({ error: "Invalid token status." });
    }

    const method = request.query.method
      ? parseRegistrationMethod(request.query.method)
      : undefined;

    if (request.query.method && !method) {
      return reply.status(400).send({ error: "Invalid registration method." });
    }

    const requestedLimit = request.query.limit
      ? parsePositiveInteger(request.query.limit)
      : null;

    const filter: QrHistoryFilter = {
      accessType: accessType ?? undefined,
      status: status ?? undefined,
      method: method ?? undefined,
      query: request.query.q?.trim() || undefined,
      limit: requestedLimit ?? 100
    };

    const lifecycle = await listQrLifecycle(filter);
    return reply.send(lifecycle);
  });

  app.get<{ Params: { tokenId?: string } }>(
    "/api/history/:tokenId",
    async (request, reply) => {
      const tokenId = parsePositiveInteger(request.params.tokenId);

      if (!tokenId) {
        return reply.status(404).send({ error: "Unknown QR token." });
      }

      const lifecycle = await getLifecycleByTokenId(tokenId);

      if (!lifecycle) {
        return reply.status(404).send({ error: "QR token not found." });
      }

      return reply.send(lifecycle);
    }
  );

  app.post<{
    Params: { accessType?: string };
    Body: { hostGuestName?: unknown };
  }>(
    "/api/issue/:accessType",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const accessType = parseAccessType(request.params.accessType);

      if (!accessType) {
        return reply.status(404).send({ error: "Unknown access type." });
      }

      const parsedHostGuestName = parseOptionalHostGuestName(
        request.body?.hostGuestName
      );

      if ("error" in parsedHostGuestName) {
        return reply.status(400).send({ error: parsedHostGuestName.error });
      }

      const issued = await issueQr(accessType, parsedHostGuestName.value);

      const qrUrl = new URL(
        `/qr/${issued.rawToken}`,
        config.qr.publicBaseUrl
      ).toString();

      const qrSvg = await QRCode.toString(qrUrl, {
        type: "svg",
        errorCorrectionLevel: "M",
        margin: 1,
        color: { dark: "#10242a", light: "#ffffff" }
      });

      const actor = getRequestActor(request.headers);

      request.log.info({ event: "guest_portal_admin_qr_issued", component: "admin_qr",
        accessType, tokenId: issued.tokenId, actor: actor.subject ?? "unidentified",
        phase: "qr_issue", outcome: "succeeded" }, "Guest portal QR issued");
      request.log.debug({ event: "admin_qr_issue_details", component: "admin_qr", tokenId: issued.tokenId,
        hostGuestName: issued.hostGuestName, actor: actor.subject ?? "unidentified", clientIp: request.ip,
        phase: "qr_issue", outcome: "succeeded" }, "Admin QR issue diagnostic details");

      return reply.send({
        tokenId: issued.tokenId,
        accessType: issued.accessType,
        accessDurationHours: issued.accessDurationHours,
        displayLabel: escapeHtml(issued.displayLabel),
        hostGuestName: issued.hostGuestName,
        expiresAt: issued.expiresAt,
        qrSvg
      });
    }
  );

  app.patch<{
    Params: { tokenId?: string };
    Body: { hostGuestName?: unknown };
  }>(
    "/api/history/:tokenId/host-guest-name",
    { bodyLimit: 1024, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const actor = getRequestActor(request.headers);
      if (!authenticated(actor) || !actor.subject || actor.subject.length > 256 ||
          !isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), "update-name")) {
        return reply.code(403).send({ error: t("msg.authenticated_same_origin_admin_action_required_3") });
      }
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, "hostGuestName") ||
          (body.hostGuestName !== null && typeof body.hostGuestName !== "string")) {
        return reply.code(400).send({ error: t("msg.exactly_one_name_as_text_null") });
      }

      const tokenId = parsePositiveInteger(request.params.tokenId);

      if (!tokenId) {
        return reply.status(404).send({ error: "Unknown QR token." });
      }

      const parsedHostGuestName = parseOptionalHostGuestName(
        request.body?.hostGuestName
      );

      if ("error" in parsedHostGuestName) {
        return reply.status(400).send({ error: parsedHostGuestName.error });
      }

      const lifecycle = await updateQrHostGuestName(
        tokenId,
        parsedHostGuestName.value
      );

      if (!lifecycle) {
        return reply.status(404).send({ error: "QR token not found." });
      }

      request.log.info({ event: "guest_portal_admin_qr_host_guest_name_updated", component: "admin_qr",
        tokenId, actor: actor.subject ?? "unidentified", phase: "guest_name_update", outcome: "succeeded" },
        "Guest portal QR host guest name updated");

      return reply.send(lifecycle);
    }
  );

  app.patch<{ Params: { registrationId: string }; Body: unknown }>(
    "/api/registrations/:registrationId/name",
    { bodyLimit: 1024, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const actor = getRequestActor(request.headers);
      if (!authenticated(actor) || !actor.subject || actor.subject.length > 256 ||
          !isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), "update-name")) {
        return reply.code(403).send({ error: t("msg.authenticated_same_origin_admin_action_required_3") });
      }
      const id = parsePositiveInteger(request.params.registrationId);
      if (!id) return reply.code(400).send({ error: t("msg.invalid_registration") });
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !("name" in body)) {
        return reply.code(400).send({ error: t("msg.exactly_field_name_required") });
      }
      const parsed = parseOptionalHostGuestName(body.name);
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      const lifecycle = await updateRegistrationName(id, parsed.value);
      if (!lifecycle) return reply.code(404).send({ error: t("msg.registration_not_found") });
      request.log.info({ event: "guest_portal_admin_name_updated", component: "admin",
        registrationId: id, actor: actor.subject, phase: "guest_name_update", outcome: "succeeded" },
        "Guest name updated");
      return reply.send(lifecycle);
    }
  );


  app.get<{ Params: { registrationId: string } }>(
    "/api/registrations/:registrationId/access-revocation", async (request, reply) => {
      const id = parsePositiveInteger(request.params.registrationId);
      if (!id) return reply.code(400).send({ error: t("msg.invalid_registration") });
      const operation = await getGuestAccessOperation(id);
      if (!operation) return reply.code(404).send({ error: t("msg.registration_not_found") });
      reply.header("Cache-Control", "no-store");
      return operation;
    }
  );

  app.post<{
    Params: { registrationId: string };
    Body: { confirmed?: boolean; retry?: boolean; idempotencyKey?: string; deleteGuest?: boolean; deletionConfirmation?: string };
  }>("/api/registrations/:registrationId/access-revocation",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const id = parsePositiveInteger(request.params.registrationId);
      const actor = getRequestActor(request.headers);
      if (!actor.subject || actor.subject.length > 256) return reply.code(403).send({ error: t("msg.authenticated_administration_required") });
      if (!id || request.body?.confirmed !== true ||
          typeof request.body.idempotencyKey !== "string" ||
          !/^[a-f0-9-]{36}$/i.test(request.body.idempotencyKey)) {
        return reply.code(400).send({ error: t("msg.confirmation_valid_request_key_required") });
      }
      if (request.body.deleteGuest === true && request.body.deletionConfirmation !== String(id)) {
        return reply.code(400).send({ error: t("msg.delete_registration_id_must_confirmed_explicitly") });
      }
      // Browser-only, same-origin action: custom header plus mandatory Origin.
      if (!isSameOriginAdminAction(request.headers, process.env.ADMIN_PUBLIC_ORIGIN?.trim(), "revoke-access")) {
        return reply.code(403).send({ error: t("msg.invalid_origin_admin_action") });
      }
      try {
        const operation = await requestGuestAccessRevocation(id, actor.subject,
          request.body.idempotencyKey, request.body.retry === true, request.body.deleteGuest === true);
        return reply.code(202).send(operation);
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 409) {
          return reply.code(statusCode).send({ error: (error as Error).message });
        }
        throw error;
      }
    }
  );
}
