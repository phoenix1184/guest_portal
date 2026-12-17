import type { PoolClient } from "pg";

import { config } from "../prod-src-config.js";
import { withTransaction } from "../db/prod-src-db-index.js";
import {
  shouldExpireQrToken
} from "./prod-src-lib-qr-token-state.js";

import {
  derivePairingCode,
  createQrAccessToken,
  getQrAccessDurationHours,
  hashPairingCode,
  hashQrAccessToken,
  type QrAccessType, qrAccessDisplayLabels } from "./prod-src-lib-qr-access.js";
import { t } from "./prod-src-lib-i18n.js";

const qrTokenUnavailableMessage =
  () => t("msg.access_code_not_available_contact_your");

export type FreshQrForDisplay = {
  qrAccessTokenId: number;
  accessType: QrAccessType;
  accessDurationHours: number;
  displayLabel: string;
  rawToken: string;
  expiresAt: Date;
};

export type ReservedQrAccess = {
  qrAccessTokenId: number;
  pairingSessionId: number;
  accessType: QrAccessType;
  accessDurationHours: number;
  pairingCode: string;
  expiresAt: Date;
};

export class QrTokenUnavailableError extends Error {
  constructor() {
    super(qrTokenUnavailableMessage());
  }
}

function addMinutes(now: Date, minutes: number): Date {
  return new Date(now.getTime() + minutes * 60 * 1000);
}

function getDisplayLabel(accessType: QrAccessType): string {
  return qrAccessDisplayLabels[accessType];
}

function getAccessTypeLockKey(accessType: QrAccessType): string {
  return `guest-portal:qr-access-type:${accessType}`;
}

function getTokenLockKey(tokenId: number): string {
  return `guest-portal:qr-access-token:${tokenId}`;
}

// Expires stale pairing sessions and tokens; accessType null = all types (token filters only).
async function expireStale(tx: PoolClient, now: Date, accessType: QrAccessType | null): Promise<void> {
  await tx.query(
    `UPDATE qr_pairing_sessions SET status = 'expired', updated_at = $1
     WHERE status = 'pending' AND expires_at <= $1`,
    [now]
  );
  await tx.query(
    `UPDATE qr_access_tokens SET status = 'expired', updated_at = $1
     WHERE status = 'available' AND ($2::text IS NULL OR access_type = $2) AND expires_at <= $1`,
    [now, accessType]
  );
  const expiredReservedTokenIds = (await tx.query<{ id: number }>(
    `SELECT id FROM qr_access_tokens
     WHERE status = 'reserved' AND ($2::text IS NULL OR access_type = $2) AND reservation_expires_at <= $1`,
    [now, accessType]
  )).rows.map((token) => token.id);

  if (expiredReservedTokenIds.length > 0) {
    await tx.query(
      `UPDATE qr_pairing_sessions SET status = 'expired', updated_at = $1
       WHERE qr_access_token_id = ANY($2::int[]) AND status = 'pending'`,
      [now, expiredReservedTokenIds]
    );
  }

  await tx.query(
    `UPDATE qr_access_tokens SET status = 'expired', updated_at = $1
     WHERE status = 'reserved' AND ($2::text IS NULL OR access_type = $2) AND reservation_expires_at <= $1`,
    [now, accessType]
  );
}

export async function expireQrTokensAndSessions(
  now = new Date()
): Promise<void> {
  await withTransaction((tx) => expireStale(tx, now, null));
}

export async function revokeAvailableQrTokensOnStartup(
  now = new Date()
): Promise<void> {
  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE qr_access_tokens SET status = 'revoked', updated_at = $1 WHERE status = 'available'`,
      [now]
    );
  });
}

export async function createFreshQrForDisplay(
  accessType: QrAccessType,
  now = new Date()
): Promise<FreshQrForDisplay> {
  return withTransaction(async (tx) => {
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [getAccessTypeLockKey(accessType)]
    );

    await expireStale(tx, now, accessType);

    await tx.query(
      `UPDATE qr_access_tokens SET status = 'revoked', updated_at = $1
       WHERE access_type = $2 AND status = 'available'`,
      [now, accessType]
    );

    const rawToken = createQrAccessToken();
    const expiresAt = addMinutes(
      now,
      config.qr.tokenTtlMinutes
    );

    const token = (await tx.query<{
      id: number; accessType: string; accessDurationHours: number; displayLabel: string; expiresAt: Date;
    }>(
      `INSERT INTO qr_access_tokens
         (token_hash, access_type, access_duration_hours, status, display_label, expires_at, updated_at)
       VALUES ($1, $2, $3, 'available', $4, $5, $6)
       RETURNING id, access_type AS "accessType", access_duration_hours AS "accessDurationHours",
                 display_label AS "displayLabel", expires_at AS "expiresAt"`,
      [hashQrAccessToken(rawToken), accessType, getQrAccessDurationHours(accessType),
        getDisplayLabel(accessType), expiresAt, now]
    )).rows[0];

    if (!token) {
      throw new Error(t("msg.qr_access_could_not_created"));
    }

    return {
      qrAccessTokenId: token.id,
      accessType: token.accessType as QrAccessType,
      accessDurationHours: token.accessDurationHours,
      displayLabel: token.displayLabel,
      rawToken,
      expiresAt: token.expiresAt
    };
  });
}

export async function reserveQrAccessToken(
  rawToken: string,
  providedNow?: Date
): Promise<ReservedQrAccess> {
  const tokenHash = hashQrAccessToken(rawToken);
  let now = providedNow ?? new Date();

  return withTransaction(async (tx) => {
    await tx.query("SET LOCAL lock_timeout = '3s'");
    await tx.query("SET LOCAL statement_timeout = '5s'");
    const candidate = (await tx.query<{ id: number }>(
      "SELECT id FROM qr_access_tokens WHERE token_hash = $1 LIMIT 1",
      [tokenHash]
    )).rows[0];

    if (!candidate) {
      throw new QrTokenUnavailableError();
    }

    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [getTokenLockKey(candidate.id)]
    );

    if (providedNow === undefined) {
      const clock = await tx.query("SELECT clock_timestamp() AS current_time");
      const value = clock.rows[0]?.current_time;
      now = value instanceof Date ? value : new Date(String(value));
      if (!Number.isFinite(now.getTime())) throw new Error("QR transaction clock unavailable.");
    }

    const token = (await tx.query<{
      id: number; accessType: string; accessDurationHours: number; status: string;
      expiresAt: Date; reservationExpiresAt: Date | null;
    }>(
      `SELECT id, access_type AS "accessType", access_duration_hours AS "accessDurationHours", status,
              expires_at AS "expiresAt", reservation_expires_at AS "reservationExpiresAt"
       FROM qr_access_tokens WHERE id = $1 LIMIT 1`,
      [candidate.id]
    )).rows[0];

    if (
      !token ||
      (token.status !== "available" && token.status !== "reserved") ||
      token.expiresAt <= now
    ) {
      throw new QrTokenUnavailableError();
    }
    if ((token.accessType !== "day" && token.accessType !== "holiday") ||
        token.accessDurationHours !== getQrAccessDurationHours(token.accessType)) {
      throw new QrTokenUnavailableError();
    }

    if (token.status === "reserved") {
      if (!token.reservationExpiresAt || token.reservationExpiresAt <= now) throw new QrTokenUnavailableError();
      const session = (await tx.query<{ id: number; pairingCodeHash: string; expiresAt: Date }>(
        `SELECT id, pairing_code_hash AS "pairingCodeHash", expires_at AS "expiresAt"
         FROM qr_pairing_sessions
         WHERE qr_access_token_id = $1 AND status = 'pending' AND expires_at > clock_timestamp()
           AND attempt_count < max_attempts LIMIT 1`,
        [token.id]
      )).rows[0];
      if (!session || session.expiresAt <= now) throw new QrTokenUnavailableError();
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const pairingCode = derivePairingCode(rawToken, config.qr.pairingCodeLength, attempt,
          config.security.hotspotCredentialEncryptionKey);
        if (hashPairingCode(pairingCode, config.security.hotspotCredentialEncryptionKey) === session.pairingCodeHash) {
          return { qrAccessTokenId: token.id, pairingSessionId: session.id,
            accessType: token.accessType, accessDurationHours: token.accessDurationHours,
            pairingCode, expiresAt: new Date(Math.min(session.expiresAt.getTime(), token.reservationExpiresAt.getTime())) };
        }
      }
      throw new QrTokenUnavailableError();
    }

    const expiresAt = new Date(Math.min(token.expiresAt.getTime(),
      addMinutes(now, config.qr.pairingTtlMinutes).getTime()));

    const updatedRows = await tx.query(
      `UPDATE qr_access_tokens
       SET status = 'reserved', reserved_at = $2, reservation_expires_at = $3, updated_at = $2
       WHERE id = $1 AND status = 'available' AND expires_at > clock_timestamp()
       RETURNING id`,
      [token.id, now, expiresAt]
    );

    if (updatedRows.rows.length !== 1) {
      throw new QrTokenUnavailableError();
    }

    let session: { id: number } | undefined;
    let pairingCode = "";
    for (let attempt = 0; attempt < 16; attempt += 1) {
      pairingCode = derivePairingCode(rawToken, config.qr.pairingCodeLength, attempt,
        config.security.hotspotCredentialEncryptionKey);
      const sessions = await tx.query<{ id: number }>(
        `INSERT INTO qr_pairing_sessions
           (qr_access_token_id, pairing_code_hash, status, expires_at, attempt_count, max_attempts, updated_at)
         VALUES ($1, $2, 'pending', $3, 0, $4, $5)
         ON CONFLICT (pairing_code_hash) DO NOTHING
         RETURNING id`,
        [token.id, hashPairingCode(pairingCode, config.security.hotspotCredentialEncryptionKey),
          expiresAt, config.qr.pairingMaxAttempts, now]
      );
      session = sessions.rows[0];
      if (session) break;
    }
    if (!session) throw new Error("QR pairing collision retries exhausted.");
    const valid = await tx.query(`
      SELECT s.id FROM public.qr_pairing_sessions s
      JOIN public.qr_access_tokens t ON t.id=s.qr_access_token_id
      WHERE s.id=$1 AND t.id=$2 AND s.status='pending' AND t.status='reserved'
        AND s.expires_at>clock_timestamp() AND t.reservation_expires_at>clock_timestamp()
        AND t.expires_at>clock_timestamp()
    `, [session.id, token.id]);
    if (valid.rows.length !== 1) throw new QrTokenUnavailableError();

    return {
      qrAccessTokenId: token.id,
      pairingSessionId: session.id,
      accessType: token.accessType as QrAccessType,
      accessDurationHours: token.accessDurationHours,
      pairingCode,
      expiresAt
    };
  });
}
