// Provider-neutral SMS dispatch. The provider itself is an adapter selected with SMS_PROVIDER
// (prod-src-lib-sms-providers.ts); everything that must hold for every provider lives here.
import type { FastifyBaseLogger } from "fastify";
import type { AppEnv } from "./prod-src-lib-app-mode.js";
import type { SmsConfig } from "./prod-src-lib-sms-config.js";
import { checkSmsPhonePolicy } from "./prod-src-lib-sms-phone-policy.js";
import { createSmsHttp, type SmsProvider, type SmsProviderOutcome } from "./prod-src-lib-sms-provider.js";
import { findSmsProvider } from "./prod-src-lib-sms-providers.js";

export type SmsMessage = {
  to: string;
  text: string;
  reference: string;
};

export type SmsAcceptance = { status: "accepted"; reference: string };
export interface SmsSender {
  send(message: SmsMessage): Promise<SmsAcceptance>;
}

export type SmsSendErrorCode =
  | "sms_disabled"
  | "sms_environment_blocked"
  | "sms_configuration_invalid"
  | "sms_input_invalid"
  | "sms_rejected"
  | "sms_outcome_unknown";

export class SmsSendError extends Error {
  constructor(public readonly code: SmsSendErrorCode) {
    super(code);
    this.name = "SmsSendError";
  }
}

const safeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** Copies only known, non-secret log fields from the adapter. */
function copyProviderLog(log: SmsProviderOutcome["log"], details: Record<string, number | string>): void {
  if (!log || typeof log !== "object") return;
  if (safeInteger(log.httpStatus)) details.httpStatus = log.httpStatus;
  if (safeInteger(log.providerErrorCode)) details.providerErrorCode = log.providerErrorCode;
  if (safeInteger(log.providerMessageErrorCode)) details.providerMessageErrorCode = log.providerMessageErrorCode;
  if (log.providerStatus !== undefined) {
    details.providerStatus = typeof log.providerStatus === "string" &&
      /^[A-Za-z_]{1,32}$/.test(log.providerStatus) ? log.providerStatus : "unrecognized";
  }
  if (typeof log.gateway === "string" && /^[a-z]{1,16}$/.test(log.gateway)) details.gateway = log.gateway;
}

export function createSmsSender(
  sms: SmsConfig,
  appEnv: AppEnv,
  transport: typeof fetch = fetch,
  logger?: Pick<FastifyBaseLogger, "info" | "debug" | "warn" | "error">
): SmsSender {
  return {
    async send(message: SmsMessage): Promise<SmsAcceptance> {
      const startedAt = Date.now();
      const details: Record<string, number | string> = {};
      const providerName = sms.enabled && typeof sms.provider?.name === "string" &&
        /^[a-z0-9]{1,32}$/.test(sms.provider.name) ? sms.provider.name : "unknown";
      const safeReference = typeof message?.reference === "string" &&
        /^[A-Za-z0-9_-]{1,64}$/.test(message.reference) ? message.reference : undefined;
      const phoneNumber = typeof message?.to === "string" &&
        /^\+[1-9]\d{7,14}$/.test(message.to) ? message.to : undefined;
      function emit(level: "info" | "warn" | "error", event: string, reason?: SmsSendErrorCode): void {
        if (!logger) return;
        const fields = {
          event, provider: providerName, reference: safeReference,
          durationMs: Math.max(0, Date.now() - startedAt), ...details, reason
        };
        try {
          logger[level](fields, "SMS dispatch event");
        } catch {
          // A logging failure must not change the dispatch outcome.
        }
        try {
          logger.debug({ ...fields, event: `${event}_detail`, phoneNumber }, "SMS dispatch detail");
        } catch {
          // Do not retry a dispatch because a logger failed.
        }
      }
      function block(code: SmsSendErrorCode): never {
        emit(code === "sms_configuration_invalid" ? "error" : "warn", "guest_sms_send_blocked", code);
        throw new SmsSendError(code);
      }
      if (appEnv !== "production" && appEnv !== "debug") {
        block("sms_environment_blocked");
      }
      if (!sms.enabled) return block("sms_disabled");
      if (!Array.isArray(sms.allowedCountries) || sms.allowedCountries.length === 0 ||
          typeof sms.sender !== "string" || !sms.sender.trim() ||
          !Number.isSafeInteger(sms.requestTimeoutMs) || sms.requestTimeoutMs < 1 ||
          sms.requestTimeoutMs > 2147483647) {
        block("sms_configuration_invalid");
      }
      let provider: SmsProvider;
      try {
        const definition = findSmsProvider(sms.provider?.name);
        if (!definition) throw new Error("unknown provider");
        provider = definition.create(sms.provider);
      } catch {
        return block("sms_configuration_invalid");
      }
      if (!message || typeof message.to !== "string" ||
          !/^\+[1-9]\d{7,14}$/.test(message.to) ||
          typeof message.text !== "string" || !message.text.trim() ||
          typeof message.reference !== "string" ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(message.reference)) {
        block("sms_input_invalid");
      }
      if (!checkSmsPhonePolicy(message.to, sms.allowedCountries).allowed) {
        block("sms_input_invalid");
      }
      const reference = message.reference;
      emit("info", "guest_sms_send_started");
      try {
        const result = await provider.send(
          { to: message.to, text: message.text, reference, sender: sms.sender },
          createSmsHttp(transport, sms.requestTimeoutMs)
        );
        copyProviderLog(result?.log, details);
        if (result?.outcome === "accepted") {
          emit("info", "guest_sms_send_accepted");
          return { status: "accepted", reference };
        }
        throw new SmsSendError(result?.outcome === "rejected" ? "sms_rejected" : "sms_outcome_unknown");
      } catch (error) {
        // Network errors, timeouts and adapter exceptions are uncertain; never retried here.
        const failure = error instanceof SmsSendError
          ? error : new SmsSendError("sms_outcome_unknown");
        emit(failure.code === "sms_rejected" ? "warn" : "error",
          failure.code === "sms_rejected" ? "guest_sms_send_rejected" : "guest_sms_send_outcome_unknown",
          failure.code);
        throw failure;
      }
    }
  };
}
