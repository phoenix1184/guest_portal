import type { FastifyInstance, FastifyBaseLogger } from 'fastify';
import { t } from "./prod-src-lib-i18n.js";

const publicErrors = {
  input_invalid: { statusCode: 400, get message() { return t("msg.invalid_request_check_your_input"); } },
  device_limit_reached: { statusCode: 409, get message() { return t("msg.maximum_number_additional_devices_guest_wi"); } },
  request_inactive: { statusCode: 409, get message() { return t("msg.device_request_no_longer_active_start"); } },
  temporarily_unavailable: { statusCode: 503, get message() { return t("msg.request_temporarily_unavailable_try_again_later"); } }
} as const;

export class PublicHttpError extends Error {
  constructor(public readonly reason: keyof typeof publicErrors) {
    super(publicErrors[reason].message);
    this.name = 'PublicHttpError';
  }
}

function readProperty(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined;
  try { return Reflect.get(error, key); } catch { return undefined; }
}

export function errorCategory(error: unknown): string {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 4 && current && !seen.has(current); depth++) {
    seen.add(current);
    const code = readProperty(current, 'code');
    if (typeof code === 'string') {
      if (['08000', '08001', '08003', '08006', '08004', '08007', '08P01', '57P01', '57P02', '57P03', '53300', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code)) return 'dependency_unavailable';
      if (['40001', '40P01', '55P03', '57014'].includes(code)) return 'database_contention';
      if (['23502', '23503', '23505', '23514', '22001', '22P02'].includes(code)) return 'database_constraint';
    }
    current = readProperty(current, 'cause');
  }
  return 'unexpected_failure';
}

type ErrorLogger = Pick<FastifyBaseLogger, 'error' | 'warn' | 'debug'>;

export function logSafeFailure(logger: ErrorLogger, event: string, error: unknown, statusCode = 500): void {
  const safeStatus = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 500;
  const fields = {
    event: /^[a-z_]{1,80}$/.test(event) ? event : 'guest_request_failed',
    reason: errorCategory(error), statusCode: safeStatus
  };
  try {
    if (safeStatus < 500) logger.warn(fields, 'Guest portal request rejected');
    else logger.error(fields, 'Guest portal operation failed');
  } catch { /* Logging must not change the response or trigger a retry. */ }
  try {
    logger.debug({ ...fields, event: 'guest_failure_diagnostic', sourceEvent: fields.event },
      'Sanitized guest portal failure diagnostic');
  } catch { /* No raw exception details at any log level. */ }
}

export function installHttpErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    if (error instanceof PublicHttpError && Object.hasOwn(publicErrors, error.reason)) {
      const details = publicErrors[error.reason];
      logSafeFailure(request.log, 'guest_http_request_rejected', error, details.statusCode);
      return reply.status(details.statusCode).type('application/json').send({
        status: 'error', reason: error.reason, message: details.message
      });
    }
    const rawStatus = readProperty(error, 'statusCode');
    const category = errorCategory(error);
    const statusCode = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
      ? rawStatus : category === 'dependency_unavailable' || category === 'database_contention' ? 503 : 500;
    const messages: Record<number, string> = {
      400: t("msg.invalid_request_check_your_input"),
      401: t("msg.sign_in_required"),
      403: t("msg.request_not_allowed"),
      404: t("msg.requested_resource_was_not_found"),
      409: t("msg.request_cannot_carried_out_in_current"),
      413: t("msg.request_too_large"),
      415: t("msg.request_format_not_supported"),
      429: t("msg.too_many_requests_try_again_later"),
      502: t("msg.required_service_could_not_complete_request"),
      503: t("msg.request_temporarily_unavailable_try_again_later"),
      504: t("msg.required_service_did_not_respond_in")
    };
    logSafeFailure(request.log, 'guest_http_request_failed', error, statusCode);
    return reply.status(statusCode).type('application/json').send({ status: 'error',
      reason: statusCode >= 500 ? statusCode === 503 ? 'temporarily_unavailable' : 'internal_error' : 'request_rejected',
      message: messages[statusCode] ?? (statusCode < 500 ? t("msg.request_could_not_processed") : t("msg.internal_error_occurred_try_again_later"))
    });
  });
}
