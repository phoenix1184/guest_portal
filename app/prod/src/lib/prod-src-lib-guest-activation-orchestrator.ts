import { logAppFailure, processFailureLogger } from './prod-src-lib-app-failure-logging.js';
import type { ActivationClaim } from './prod-src-lib-guest-activation-claims.js';
import type { ActivationConnection } from './prod-src-lib-guest-activation-persist.js';

export type ActivationRouterIdentity = { id: string; username: string };

// Adapters own short DB transactions. No adapter may retain a DB client between calls.
// Router lookup must validate ownership metadata, profile and any known router ID.
export type ActivationOrchestrationPorts = {
  prepare(): Promise<void>;
  claim(): Promise<ActivationClaim | null>;
  authorize(claim: ActivationClaim, step: 'lookup' | 'create' | 'login'): Promise<void>;
  lookupOwnedUser(claim: ActivationClaim): Promise<ActivationRouterIdentity | null>;
  createUser(claim: ActivationClaim): Promise<ActivationRouterIdentity>;
  recordUser(claim: ActivationClaim, user: ActivationRouterIdentity): Promise<void>;
  persist(claim: ActivationClaim): Promise<unknown>;
  login(claim: ActivationClaim): Promise<void>;
  finish(claim: ActivationClaim): Promise<ActivationConnection>;
  defer(claim: ActivationClaim, code: string): Promise<boolean>;
};

export type ActivationOrchestrationResult =
  | { status: 'not_claimed' }
  | { status: 'ok'; connection: ActivationConnection };

// Called by activateGuestWithRouter (guest-activation-adapter) from the activation route.
export async function orchestrateGuestActivation(ports: ActivationOrchestrationPorts): Promise<ActivationOrchestrationResult> {
  await ports.prepare();
  const claim = await ports.claim();
  if (!claim) return { status: 'not_claimed' };
  let failureCode = 'ACTIVATION_LOOKUP_FAILED';
  try {
    await ports.authorize(claim, 'lookup');
    let user = await ports.lookupOwnedUser(claim);
    if (!user) {
      failureCode = 'ACTIVATION_CREATE_UNCERTAIN';
      // Commits outcome_unknown BEFORE sending the create request.
      // Never retry create here, including after timeout or malformed response.
      await ports.authorize(claim, 'create');
      user = await ports.createUser(claim);
    }
    failureCode = 'ACTIVATION_IDENTITY_RECORD_FAILED';
    await ports.recordUser(claim, user);
    failureCode = 'ACTIVATION_PERSIST_FAILED';
    await ports.persist(claim);
    failureCode = 'ACTIVATION_LOGIN_FAILED';
    await ports.authorize(claim, 'login');
    await ports.login(claim);
    failureCode = 'ACTIVATION_FINISH_FAILED';
    const connection = await ports.finish(claim);
    return { status: 'ok', connection };
  } catch (error) {
    // A stale worker must never delete a user or overwrite the successor's state.
    // Defer performs the token-guarded transition; uncertain results need review.
    try {
      await ports.defer(claim, failureCode);
    } catch (deferError) {
      // Preserve the original failure. An unreleased lease remains fail-closed.
      // Log only a sanitized code so the stuck lease is visible, never the error text.
      logAppFailure(processFailureLogger, 'activation_defer_failed', deferError, 'activation');
    }
    throw error;
  }
}
