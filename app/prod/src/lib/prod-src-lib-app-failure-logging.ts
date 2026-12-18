const dependencyCodes = new Set([
  '08000', '08001', '08003', '08006', '08004', '08007', '08P01',
  '57P01', '57P02', '57P03', '53300',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'
]);
const contentionCodes = new Set(['40001', '40P01', '55P03', '57014']);
const constraintCodes = new Set(['23502', '23503', '23505', '23514', '22001', '22P02']);
const safeCodes = new Set([...dependencyCodes, ...contentionCodes, ...constraintCodes,
  'FST_ERR_VALIDATION', 'FST_ERR_CTP_INVALID_JSON_BODY', 'FST_ERR_CTP_BODY_TOO_LARGE',
  'FST_ERR_CTP_INVALID_MEDIA_TYPE']);
const phases = new Set(['startup', 'database_boundary', 'extension_worker',
  'revocation_worker', 'reactivation_worker', 'expiry_cleanup_worker', 'activation', 'http_listener', 'plugin_registration', 'idle_connection']);

export type AppFailureLogger = {
  error(fields: Record<string, unknown>, message: string): unknown;
  debug?(fields: Record<string, unknown>, message: string): unknown;
};

function ownValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; }
  catch { return undefined; }
}

export function appDiagnosticCode(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    const code = ownValue(current, 'code');
    if (typeof code === 'string' && safeCodes.has(code)) return code;
    current = ownValue(current, 'cause');
  }
  return 'unclassified';
}

export function appFailureFields(event: string, error: unknown, phase: string) {
  const errorCode = appDiagnosticCode(error);
  const safePhase = phases.has(phase) ? phase : 'startup';
  const reason = dependencyCodes.has(errorCode) ? 'dependency_unavailable'
    : contentionCodes.has(errorCode) ? 'database_contention'
    : constraintCodes.has(errorCode) ? 'database_constraint' : 'unexpected_failure';
  return {
    event: /^[a-z_]{1,80}$/.test(event) ? event : 'guest_operation_failed',
    component: safePhase === 'idle_connection' ? 'guest_database' : 'guest_app',
    phase: safePhase, outcome: 'failed', reason, errorCode
  };
}

export function logAppFailure(
  logger: AppFailureLogger, event: string, error: unknown, phase: string
): void {
  const fields = appFailureFields(event, error, phase);
  try { logger.error(fields, 'Guest portal operation failed'); }
  catch { /* Never change application behavior because a log sink failed. */ }
  try {
    logger.debug?.({ ...fields, event: 'guest_app_failure_diagnostic', sourceEvent: fields.event },
      'Sanitized guest portal failure diagnostic');
  } catch { /* Never expose the original exception. */ }
}

export const processFailureLogger: AppFailureLogger = {
  error(fields, _message) {
    console.error(JSON.stringify({ ...fields, level: 50, time: Date.now(), msg: 'Guest portal log event' }));
  }
};

const observedPools = new WeakSet<object>();
type ErrorEventSource = { on(event: 'error', listener: (error: unknown) => void): unknown };

export function attachPoolErrorLogger(
  pool: ErrorEventSource, logger: AppFailureLogger = processFailureLogger
): void {
  if (observedPools.has(pool)) return;
  pool.on('error', error => {
    logAppFailure(logger, 'guest_database_pool_error', error, 'idle_connection');
  });
  observedPools.add(pool);
}
