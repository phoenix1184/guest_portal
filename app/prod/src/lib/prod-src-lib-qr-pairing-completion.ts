import type { PoolClient } from "pg";

import { withTransaction } from "../db/prod-src-db-index.js";
import type { QrAccessType } from "./prod-src-lib-qr-access.js";

export type QrPairingCompletionInput = {
  qrAccessTokenId: number;
  pairingSessionId: number;
  registrationId: number;
  deviceId: number;
  accessType: QrAccessType;
  requestId?: string;
  now?: Date;
};

function tokenLockKey(tokenId: number): string {
  return `guest-portal:qr-access-token:${tokenId}`;
}

function sessionLockKey(sessionId: number): string {
  return `guest-portal:qr-pairing-session:${sessionId}`;
}

function getRequestId(value?: string): string | null {
  const requestId = value?.trim();

  return requestId || null;
}

function auditMetadata(input: QrPairingCompletionInput): string {
  return JSON.stringify({
    qrAccessTokenId: input.qrAccessTokenId,
    qrPairingSessionId: input.pairingSessionId,
    registrationId: input.registrationId,
    deviceId: input.deviceId,
    accessType: input.accessType
  });
}

const insertAudit = `INSERT INTO admin_audit_log
    (actor_type, action, target_type, target_id, result, request_id, metadata_json)
  VALUES ('system', $1, $2, $3, $4, $5, $6::jsonb)`;

async function lockClaimedPairing(
  tx: PoolClient,
  input: QrPairingCompletionInput
): Promise<"reserved" | "consumed"> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionLockKey(input.pairingSessionId)]);
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tokenLockKey(input.qrAccessTokenId)]);

  const pairing = (await tx.query<{
    pairingSessionStatus: string; claimedRegistrationId: number | null; claimedDeviceId: number | null;
    pairingSessionTokenId: number; qrAccessTokenId: number; qrAccessTokenStatus: string;
    consumedRegistrationId: number | null; consumedDeviceId: number | null;
  }>(
    `SELECT s.status AS "pairingSessionStatus",
            s.claimed_registration_id AS "claimedRegistrationId",
            s.claimed_device_id AS "claimedDeviceId",
            s.qr_access_token_id AS "pairingSessionTokenId",
            t.id AS "qrAccessTokenId", t.status AS "qrAccessTokenStatus",
            t.consumed_registration_id AS "consumedRegistrationId",
            t.consumed_device_id AS "consumedDeviceId"
     FROM qr_pairing_sessions s
     JOIN qr_access_tokens t ON s.qr_access_token_id = t.id
     WHERE s.id = $1 AND t.id = $2 LIMIT 1`,
    [input.pairingSessionId, input.qrAccessTokenId]
  )).rows[0];

  if (
    !pairing ||
    pairing.pairingSessionStatus !== "claimed" ||
    pairing.claimedRegistrationId !== input.registrationId ||
    pairing.claimedDeviceId !== input.deviceId ||
    pairing.pairingSessionTokenId !== input.qrAccessTokenId ||
    pairing.qrAccessTokenId !== input.qrAccessTokenId ||
    (pairing.qrAccessTokenStatus !== "reserved" && pairing.qrAccessTokenStatus !== "consumed") ||
    (pairing.qrAccessTokenStatus === "consumed" &&
      (pairing.consumedRegistrationId !== input.registrationId || pairing.consumedDeviceId !== input.deviceId))
  ) {
    throw new Error(
      "QR pairing cannot be moved into the expected completion state."
    );
  }
  return pairing.qrAccessTokenStatus;
}

export async function completeQrPairingActivation(
  input: QrPairingCompletionInput
): Promise<void> {
  const now = input.now ?? new Date();
  const requestId = getRequestId(input.requestId);
  const metadata = auditMetadata(input);
  const sessionId = String(input.pairingSessionId);

  await withTransaction(async (tx) => {
    const state = await lockClaimedPairing(tx, input);
    if (state === "consumed") {
      // Session/token transaction locks serialize repeated completion calls.
      const existingSuccess = await tx.query(
        `SELECT id FROM admin_audit_log
         WHERE action = 'qractivationsucceeded' AND target_type = 'qrpairingsession'
           AND target_id = $1 AND result = 'success' LIMIT 1`,
        [sessionId]
      );
      if (existingSuccess.rows.length === 0) {
        await tx.query(insertAudit,
          ["qractivationsucceeded", "qrpairingsession", sessionId, "success", requestId, metadata]);
      }
      return;
    }

    const tokenRows = await tx.query(
      `UPDATE qr_access_tokens
       SET status = 'consumed', consumed_at = $2, consumed_registration_id = $3,
           consumed_device_id = $4, updated_at = $2
       WHERE id = $1 AND status = 'reserved' RETURNING id`,
      [input.qrAccessTokenId, now, input.registrationId, input.deviceId]
    );

    if (tokenRows.rows.length !== 1) {
      throw new Error("QR token could not be marked as consumed.");
    }

    await tx.query(insertAudit,
      ["qrtokenconsumed", "qrtoken", String(input.qrAccessTokenId), "success", requestId, metadata]);
    await tx.query(insertAudit,
      ["qractivationsucceeded", "qrpairingsession", sessionId, "success", requestId, metadata]);
  });
}

export async function failQrPairingActivation(
  input: QrPairingCompletionInput
): Promise<void> {
  const now = input.now ?? new Date();
  const requestId = getRequestId(input.requestId);

  await withTransaction(async (tx) => {
    const state = await lockClaimedPairing(tx, input);
    if (state === "consumed") return;

    const sessionRows = await tx.query(
      `UPDATE qr_pairing_sessions SET status = 'failed', failed_at = $2, updated_at = $2
       WHERE id = $1 AND status = 'claimed' RETURNING id`,
      [input.pairingSessionId, now]
    );

    if (sessionRows.rows.length !== 1) {
      throw new Error("QR pairing session could not be completed as failed.");
    }

    const tokenRows = await tx.query(
      `UPDATE qr_access_tokens SET status = 'failed', failed_at = $2, updated_at = $2
       WHERE id = $1 AND status = 'reserved' RETURNING id`,
      [input.qrAccessTokenId, now]
    );

    if (tokenRows.rows.length !== 1) {
      throw new Error("QR token could not be completed as failed.");
    }

    await tx.query(insertAudit,
      ["qractivationfailed", "qrpairingsession", String(input.pairingSessionId), "failed", requestId, auditMetadata(input)]);
  });
}
