import type { FastifyInstance, FastifyReply } from "fastify";
import {
  requestSmsChallenge,
  SmsFlowError,
  verifySmsChallenge,
  type SmsRegistrationDeps
} from "../lib/prod-src-lib-sms-registration.js";
import { t } from "../lib/prod-src-lib-i18n.js";

type SmsRegisterBody = { phone?: unknown; fullName?: unknown; isHolidayGuest?: unknown; clientMac?: unknown };
type SmsVerifyBody = { challengeId?: unknown; phone?: unknown; clientMac?: unknown; code?: unknown };

function sendFlowError(reply: FastifyReply, error: unknown, log: FastifyInstance["log"], event: string) {
  if (error instanceof SmsFlowError) {
    if (error.extra.retryAfter !== undefined) reply.header("Retry-After", String(error.extra.retryAfter));
    return reply.status(error.statusCode).send({
      status: "error",
      reason: error.reason,
      message: error.message,
      ...(error.extra.attemptsRemaining !== undefined ? { attemptsRemaining: error.extra.attemptsRemaining } : {}),
      ...(error.extra.registrationId !== undefined ? { registrationId: error.extra.registrationId } : {}),
      ...(error.extra.deviceId !== undefined ? { deviceId: error.extra.deviceId } : {})
    });
  }
  log.error({ event, reason: "unexpected_failure" }, "SMS registration request failed");
  return reply.status(503).send({
    status: "error",
    reason: "temporarily_unavailable",
    message: t("msg.sms_registration_temporarily_unavailable_try_again")
  });
}

export function smsRegistrationRoutes(deps: SmsRegistrationDeps) {
  return async function registerSmsRoutes(app: FastifyInstance): Promise<void> {
    app.post<{ Body: SmsRegisterBody }>("/sms/register", async (request, reply) => {
      try {
        const result = await requestSmsChallenge(deps, {
          phone: request.body?.phone,
          fullName: request.body?.fullName,
          isHolidayGuest: request.body?.isHolidayGuest,
          clientMac: request.body?.clientMac,
          clientIp: request.ip?.trim() || null
        });
        return reply.status(202).send({
          status: result.status,
          challengeId: result.challengeId,
          codeLength: result.codeLength,
          expiresAt: result.expiresAt,
          delivery: result.delivery
        });
      } catch (error) {
        if (error instanceof SmsFlowError &&
            ["device_already_active", "device_limit_reached", "registration_inactive", "challenge_superseded"].includes(error.reason)) {
          app.log.warn({ event: "guest_sms_registration_rejected", reason: error.reason }, "SMS registration rejected");
          return reply.status(409).send({
            status: "error",
            message: t("msg.code_request_could_not_completed_check_2")
          });
        }
        return sendFlowError(reply, error, app.log, "guest_sms_register_failed");
      }
    });

    app.post<{ Body: SmsVerifyBody }>("/sms/verify", async (request, reply) => {
      try {
        const result = await verifySmsChallenge(deps, {
          challengeId: request.body?.challengeId,
          phone: request.body?.phone,
          clientMac: request.body?.clientMac,
          code: request.body?.code,
          clientIp: request.ip?.trim() || null
        });
        return reply.status(200).send(result);
      } catch (error) {
        return sendFlowError(reply, error, app.log, "guest_sms_verify_failed");
      }
    });
  };
}
