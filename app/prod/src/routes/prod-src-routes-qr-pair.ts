import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { logSafeFailure } from '../lib/prod-src-lib-http-errors.js';
import { config } from '../prod-src-config.js';
import { pool } from '../db/prod-src-db-index.js';
import { normalizeMac } from '../lib/prod-src-lib-guest-access.js';
import { MikroTikClient } from '../lib/prod-src-lib-mikrotik-client.js';
import { createSmsDeviceAuthorization, SmsDeviceAuthorizationError } from '../lib/prod-src-lib-sms-device-authorization.js';
import { claimQrPairing } from '../lib/prod-src-lib-qr-pairing-claim.js';
import { QrPairingUnavailableError } from '../lib/prod-src-lib-qr-pairing-errors.js';
import { completeQrPairingActivation, failQrPairingActivation } from '../lib/prod-src-lib-qr-pairing-completion.js';
import { isValidPairingCode, normalizePairingCode } from '../lib/prod-src-lib-qr-access.js';
import { pairingBudgets } from '../lib/prod-src-lib-qr-security-budget.js';
import { reserveOtpBudgets, type BudgetResult } from '../lib/prod-src-lib-otp-security-budget.js';
import { activateAndLoginHotspotAccess } from './prod-src-routes-activate-hotspot-access.js';
import { t } from "../lib/prod-src-lib-i18n.js";

type QrPairBody = { pairingCode?: unknown; clientMac?: unknown };
type QrPairDependencies = {
  mikrotikClient?: { findHotspotHost(macAddress: string): Promise<{ address?: string; 'mac-address'?: string } | null> };
  reserveBudget?: (input: { sourceIp: string; clientMac: string }) => Promise<BudgetResult>;
  claimPairing?: typeof claimQrPairing;
  activateAccess?: typeof activateAndLoginHotspotAccess;
  completeActivation?: typeof completeQrPairingActivation;
  failActivation?: typeof failQrPairingActivation;
};
const unavailableMessage = () => t("msg.access_code_not_available_contact_your");
const temporaryErrorMessage = () => t("msg.device_check_currently_unavailable_try_again");
function requestIdFromLogger(_logger: FastifyBaseLogger, value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function logQrEvent(logger: FastifyBaseLogger, level: 'info' | 'warn' | 'error',
  fields: Record<string, unknown>, message: string): void {
  try { logger[level](fields, message); }
  catch { /* Diagnostics must never change claim, activation or completion outcomes. */ }
}

export async function qrPairRoutes(app: FastifyInstance, dependencies: QrPairDependencies = {}) {
  const mikrotikClient = dependencies.mikrotikClient ?? new MikroTikClient(config.mikrotik);
  const authorizeDevice = createSmsDeviceAuthorization({ guestNetworkCidr: config.qr.guestNetworkCidr, mikrotikClient });
  const reserveBudget = dependencies.reserveBudget ?? (async (input: { sourceIp: string; clientMac: string }) =>
    reserveOtpBudgets(pool, pairingBudgets(
      config.security.hotspotCredentialEncryptionKey, input.sourceIp, input.clientMac,
      config.qr.pairingMaxAttempts || 5, Math.min(86400, config.qr.pairingTtlMinutes * 60)
    )));
  const claimPairing = dependencies.claimPairing ?? claimQrPairing;
  const activateAccess = dependencies.activateAccess ?? activateAndLoginHotspotAccess;
  const completeActivation = dependencies.completeActivation ?? completeQrPairingActivation;

  app.post<{ Body: QrPairBody }>('/qr/pair', async (request, reply) => {
    if (!config.qr.enabled) return reply.status(503).send({ status: 'error', message: t("msg.qr_access_not_available") });
    const pairingCode = typeof request.body?.pairingCode === 'string' ? normalizePairingCode(request.body.pairingCode) : null;
    const clientMac = typeof request.body?.clientMac === 'string' ? normalizeMac(request.body.clientMac) : null;
    if (!pairingCode || !isValidPairingCode(pairingCode, config.qr.pairingCodeLength) || !clientMac) {
      request.log.warn({ event: 'guest_qr_input_rejected', requestId: request.id, reason: 'invalid_input' }, 'QR pairing input rejected');
      request.log.debug({ event: 'guest_qr_input_rejected', requestId: request.id, reason: 'invalid_input', sourceIp: request.ip, clientMac: clientMac || null, clientMacValid: Boolean(clientMac) }, 'QR pairing rejection client context');
      return reply.status(400).send({ status: 'error', message: unavailableMessage() });
    }
    // Authorize the target before charging persistent budgets or claiming a code.
    // The QR scanning device may be different and need not join the guest WLAN.
    let clientIp: string;
    try {
      await authorizeDevice({ clientMac, clientIp: request.ip });
      clientIp = request.ip.trim().replace(/^::ffff:/i, '');
    } catch (error) {
      if (error instanceof SmsDeviceAuthorizationError && error.reason === 'device_not_authorized') {
        request.log.warn({ event: 'guest_qr_host_rejected', requestId: request.id, reason: 'device_not_authorized' }, 'QR target device rejected');
        request.log.debug({ event: 'guest_qr_device_context', requestId: request.id, sourceIp: request.ip, peerIp: request.raw.socket.remoteAddress, guestNetworkCidr: config.qr.guestNetworkCidr, clientMac }, 'QR target device rejection context');
        return reply.status(403).send({ status: 'error', message: unavailableMessage() });
      }
      request.log.error({ event: 'guest_qr_host_validation_failed', requestId: request.id, reason: 'device_check_unavailable' }, 'QR target device check unavailable');
      return reply.status(503).send({ status: 'error', message: temporaryErrorMessage() });
    }
    try {
      const budget = await reserveBudget({ sourceIp: request.ip, clientMac });
      if (!budget.allowed) {
        request.log.warn({ event: 'guest_qr_budget_exhausted', requestId: request.id, reason: 'budget_exhausted', retryAfter: budget.retryAfter }, 'QR pairing rate limited');
        request.log.debug({ event: 'guest_qr_budget_exhausted', requestId: request.id, reason: 'budget_exhausted', retryAfter: budget.retryAfter, sourceIp: request.ip, clientMac }, 'QR pairing rejection client context');
        return reply.header('Retry-After', String(budget.retryAfter)).status(429)
          .send({ status: 'error', message: unavailableMessage() });
      }
    } catch (error) {
      request.log.error({ event: 'guest_qr_budget_reservation_failed', requestId: request.id, reason: 'budget_unavailable' }, 'QR pairing budget reservation failed');
      return reply.status(503).send({ status: 'error', message: temporaryErrorMessage() });
    }
    const requestId = requestIdFromLogger(request.log, request.id);
    let claim;
    try {
      claim = await claimPairing({ pairingCode, clientMac, clientIp, requestId });
    } catch (error) {
      if (error instanceof QrPairingUnavailableError) {
        request.log.warn({ event: 'guest_qr_pairing_rejected', requestId: request.id, reason: 'pairing_unavailable' }, 'QR pairing unavailable');
        request.log.debug({ event: 'guest_qr_pairing_rejected', requestId: request.id, reason: 'pairing_unavailable', sourceIp: request.ip, clientMac, clientIp }, 'QR pairing rejection client context');
        return reply.status(400).send({ status: 'error', message: unavailableMessage() });
      }
      logSafeFailure(request.log, 'guest_qr_pairing_claim_failed', error, 500);
      return reply.status(500).send({ status: 'error', message: unavailableMessage() });
    }
    const completionInput = {
      qrAccessTokenId: claim.qrAccessTokenId, pairingSessionId: claim.pairingSessionId,
      registrationId: claim.registrationId, deviceId: claim.deviceId, accessType: claim.accessType, requestId
    };
    const claimDisposition = claim.claimDisposition === 'created' || claim.claimDisposition === 'reused'
      ? claim.claimDisposition : 'unknown';
    const logFields = {
      qrAccessTokenId: claim.qrAccessTokenId, qrPairingSessionId: claim.pairingSessionId,
      registrationId: claim.registrationId, deviceId: claim.deviceId,
      requestId: request.id, registrationMethod: 'qr', claimDisposition
    };
    logQrEvent(request.log, 'info', {
      event: claimDisposition === 'created' ? 'guest_qr_claim_created'
        : claimDisposition === 'reused' ? 'guest_qr_claim_reused' : 'guest_qr_claim_ready',
      ...logFields, phase: 'claim_committed', outcome: 'succeeded'
    }, 'QR pairing claim ready');
    let result: Awaited<ReturnType<typeof activateAndLoginHotspotAccess>>;
    try {
      result = await activateAccess(claim.registrationId, request.log, claim.deviceId);
    } catch {
      // A failed or timed-out call may already have created router state.
      // Retain the device-bound claim; do not turn an uncertain outcome into terminal failure.
      // An operation already parked for manual review will not succeed by retrying: say so.
      const parked = await pool.query(
        `SELECT 1 FROM public.guest_activation_operations WHERE registration_id=$1 AND device_id=$2 AND status='needs_review'`,
        [claim.registrationId, claim.deviceId]).then(r => r.rowCount === 1, () => false);
      if (parked) {
        logQrEvent(request.log, 'warn', { event: 'guest_qr_activation_needs_review', ...logFields,
          phase: 'activation', outcome: 'needs_review', retryable: false, reason: 'activation_needs_review'
        }, 'QR activation needs manual review');
        return reply.status(502).send({
          status: 'activation_pending', reason: 'qr_activation_review', retryable: false,
          message: t("msg.qr_activation_needs_review")
        });
      }
      logQrEvent(request.log, 'warn', { event: 'guest_qr_activation_pending', ...logFields,
        phase: 'activation', outcome: 'pending', retryable: true, reason: 'activation_not_completed'
      }, 'QR activation requires retry');
      return reply.status(502).send({
        status: 'activation_pending', reason: 'qr_activation_pending', retryable: true,
        message: t("msg.wi_fi_activation_not_confirmed_yet")
      });
    }
    try {
      await completeActivation(completionInput);
    } catch {
      logQrEvent(request.log, 'error', { event: 'guest_qr_completion_pending', ...logFields,
        phase: 'completion', outcome: 'pending', retryable: true, reason: 'completion_not_persisted'
      }, 'QR login completed but finalization requires retry');
      return reply.status(503).send({
        status: 'activation_pending', reason: 'qr_completion_pending', retryable: true,
        message: t("msg.wi_fi_sign_in_has_been")
      });
    }
    logQrEvent(request.log, 'info', { event: 'guest_qr_activation_succeeded', ...logFields,
      accessType: claim.accessType, phase: 'completion_committed', outcome: 'succeeded'
    }, 'QR guest access activated');
    return reply.status(200).send(result);
  });
}
