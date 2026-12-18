import { config } from "../prod-src-config.js";
import { withTransaction } from "../db/prod-src-db-index.js";
import {
  getQrAccessDurationHours,
  hashPairingCode,
  type QrAccessType
} from "./prod-src-lib-qr-access.js";
import {
  QrPairingUnavailableError
} from "./prod-src-lib-qr-pairing-errors.js";

export type QrPairingClaim = {
  qrAccessTokenId: number;
  pairingSessionId: number;
  registrationId: number;
  deviceId: number;
  accessType: QrAccessType;
  accessDurationHours: number;
  // Diagnostic metadata only; never use this field to authorize or activate access.
  claimDisposition?: "created" | "reused";
};

function getPairingSessionLockKey(pairingSessionId: number): string {
  return `guest-portal:qr-pairing-session:${pairingSessionId}`;
}

function getQrTokenLockKey(qrAccessTokenId: number): string {
  return `guest-portal:qr-access-token:${qrAccessTokenId}`;
}

function getAccessType(
  value: string
): QrAccessType {
  if (value === "day" || value === "holiday") {
    return value;
  }

  throw new Error("QR token has an invalid access type.");
}

function getRequestId(
  value: string | undefined
): string | null {
  const normalized = value?.trim();

  return normalized || null;
}

export async function claimQrPairing(input: {
  pairingCode: string;
  clientMac: string;
  clientIp: string;
  requestId?: string;
  now?: Date;
}): Promise<QrPairingClaim> {
  let now = input.now ?? new Date();
  const pairingCodeHash = hashPairingCode(input.pairingCode);
  const requestId = getRequestId(input.requestId);

  return withTransaction(async (tx) => {
    await tx.query("SET LOCAL lock_timeout = '3s'");
    await tx.query("SET LOCAL statement_timeout = '5s'");
    const candidate = (await tx.query<{ pairingSessionId: number }>(
      `SELECT id AS "pairingSessionId" FROM qr_pairing_sessions WHERE pairing_code_hash = $1 LIMIT 1`,
      [pairingCodeHash]
    )).rows[0];

    if (!candidate) {
      throw new QrPairingUnavailableError();
    }

    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [getPairingSessionLockKey(candidate.pairingSessionId)]
    );

    const session = (await tx.query<{
      pairingSessionId: number; qrAccessTokenId: number; status: string; expiresAt: Date;
      attemptCount: number; maxAttempts: number; claimedRegistrationId: number | null;
      claimedDeviceId: number | null; claimedClientMac: string | null;
    }>(
      `SELECT id AS "pairingSessionId", qr_access_token_id AS "qrAccessTokenId", status,
              expires_at AS "expiresAt", attempt_count AS "attemptCount", max_attempts AS "maxAttempts",
              claimed_registration_id AS "claimedRegistrationId", claimed_device_id AS "claimedDeviceId",
              claimed_client_mac AS "claimedClientMac"
       FROM qr_pairing_sessions WHERE id = $1 AND pairing_code_hash = $2 LIMIT 1`,
      [candidate.pairingSessionId, pairingCodeHash]
    )).rows[0];

    if (!session) {
      throw new QrPairingUnavailableError();
    }

    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [getQrTokenLockKey(session.qrAccessTokenId)]
    );

    if (input.now === undefined) {
      const clock = await tx.query("SELECT clock_timestamp() AS current_time");
      const value = clock.rows[0]?.current_time;
      now = value instanceof Date ? value : new Date(String(value));
      if (!Number.isFinite(now.getTime())) throw new Error("QR transaction clock unavailable.");
    }

    const token = (await tx.query<{
      qrAccessTokenId: number; accessType: string; accessDurationHours: number;
      status: string; reservationExpiresAt: Date | null;
    }>(
      `SELECT id AS "qrAccessTokenId", access_type AS "accessType",
              access_duration_hours AS "accessDurationHours", status,
              reservation_expires_at AS "reservationExpiresAt"
       FROM qr_access_tokens WHERE id = $1 LIMIT 1`,
      [session.qrAccessTokenId]
    )).rows[0];

    if (
      !token ||
      (session.status !== "pending" && session.status !== "claimed") ||
      (session.status === "pending" && (
        session.expiresAt <= now ||
        // Nothing increments attempt_count: a wrong code cannot be tied to a session. The effective brake on
        // guessing is the per-IP/MAC pairing budget (pairingBudgets) plus the global QR budget alarm.
        (session.maxAttempts > 0 && session.attemptCount >= session.maxAttempts) ||
        token.status !== "reserved" || token.reservationExpiresAt === null ||
        token.reservationExpiresAt <= now
      )) ||
      (session.status === "claimed" && token.status !== "consumed")
    ) {
      throw new QrPairingUnavailableError();
    }

    const accessType = getAccessType(token.accessType);
    const accessDurationHours =
      getQrAccessDurationHours(accessType);

    if (token.accessDurationHours !== accessDurationHours) {
      throw new Error("QR token has an invalid access duration.");
    }

    // Recovery reuses only the already claimed target; no second guest is inserted.
    if (session.status === "claimed") {
      const registrationId = session.claimedRegistrationId;
      const deviceId = session.claimedDeviceId;
      if (session.claimedClientMac !== input.clientMac ||
          typeof registrationId !== "number" || !Number.isSafeInteger(registrationId) || registrationId < 1 ||
          typeof deviceId !== "number" || !Number.isSafeInteger(deviceId) || deviceId < 1) {
        throw new QrPairingUnavailableError();
      }
      await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [registrationId]);
      const eligible = await tx.query(`
        SELECT r.id FROM public.registrations r
        JOIN public.registration_devices d ON d.registration_id=r.id
        JOIN public.qr_pairing_sessions s ON s.claimed_registration_id=r.id AND s.claimed_device_id=d.id
        JOIN public.qr_access_tokens t ON t.id=s.qr_access_token_id
        WHERE r.id=$1 AND d.id=$2 AND d.client_mac=$3
          AND r.registration_method='qr' AND r.status='verified' AND r.access_revoked_at IS NULL
          AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
          AND s.id=$4 AND s.status='claimed' AND s.claimed_client_mac=$3
          AND t.id=$5 AND t.status='consumed'
          AND t.consumed_registration_id=r.id AND t.consumed_device_id=d.id
          AND ((d.status='verified' AND d.verified_at+make_interval(
            mins=>$6::integer)>clock_timestamp())
            OR (d.status='active' AND EXISTS (
              SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.device_id=d.id
                AND h.active=true AND h.ends_at>clock_timestamp()
            )))
        FOR UPDATE OF r,d,s,t
      `, [registrationId, deviceId, input.clientMac, session.pairingSessionId, token.qrAccessTokenId,
        config.access.verifiedActivationTtlMinutes]);
      if (eligible.rows.length !== 1) throw new QrPairingUnavailableError();
      return { qrAccessTokenId: token.qrAccessTokenId, pairingSessionId: session.pairingSessionId,
        registrationId, deviceId, accessType, accessDurationHours, claimDisposition: "reused" as const };
    }

    const registration = (await tx.query<{ registrationId: number }>(
      `INSERT INTO registrations
         (email, phone, full_name, registration_method, locale, status, is_holiday_guest,
          access_duration_hours, verified_at)
       VALUES (NULL, NULL, (SELECT host_guest_name FROM public.qr_access_tokens WHERE id = $1),
               'qr', $2, 'verified', $3, $4, $5)
       RETURNING id AS "registrationId"`,
      [token.qrAccessTokenId, config.locale, accessType === "holiday", accessDurationHours, now]
    )).rows[0];

    if (!registration) {
      throw new Error("QR registration could not be created.");
    }

    const device = (await tx.query<{ deviceId: number }>(
      `INSERT INTO registration_devices (registration_id, client_mac, status, request_type, verified_at, last_ip)
       VALUES ($1, $2, 'verified', 'initial', $3, $4)
       RETURNING id AS "deviceId"`,
      [registration.registrationId, input.clientMac, now, input.clientIp]
    )).rows[0];

    if (!device) {
      throw new Error("QR device could not be created.");
    }

    const claimedSessions = await tx.query(
      `UPDATE qr_pairing_sessions
       SET status = 'claimed', claimed_at = $2, claimed_registration_id = $3, claimed_device_id = $4,
           claimed_client_mac = $5, claimed_client_ip = $6, updated_at = $2
       WHERE id = $1 AND status = 'pending' AND expires_at > clock_timestamp()
         AND (max_attempts = 0 OR attempt_count < max_attempts)
       RETURNING id`,
      [session.pairingSessionId, now, registration.registrationId, device.deviceId, input.clientMac, input.clientIp]
    );

    if (claimedSessions.rows.length !== 1) {
      throw new QrPairingUnavailableError();
    }

    // Consume atomically with the claim, before any external router activation.
    const consumed = await tx.query(
      `UPDATE qr_access_tokens
       SET status = 'consumed', consumed_at = $2, consumed_registration_id = $3,
           consumed_device_id = $4, updated_at = $2
       WHERE id = $1 AND status = 'reserved' AND reservation_expires_at > clock_timestamp()
       RETURNING id`,
      [token.qrAccessTokenId, now, registration.registrationId, device.deviceId]
    );
    if (consumed.rows.length !== 1) throw new QrPairingUnavailableError();

    const auditMetadata = JSON.stringify({
      qrAccessTokenId: token.qrAccessTokenId,
      qrPairingSessionId: session.pairingSessionId,
      registrationId: registration.registrationId,
      deviceId: device.deviceId,
      accessType,
      accessDurationHours
    });
    const audit = `INSERT INTO admin_audit_log
        (actor_type, action, target_type, target_id, result, request_id, metadata_json)
       VALUES ('system', $1, $2, $3, 'success', $4, $5::jsonb)`;
    await tx.query(audit, ["qrtokenconsumed", "qrtoken", String(token.qrAccessTokenId), requestId, auditMetadata]);
    await tx.query(audit, ["qrpairingsessionclaimed", "qrpairingsession", String(session.pairingSessionId), requestId, auditMetadata]);

    return {
      qrAccessTokenId: token.qrAccessTokenId,
      pairingSessionId: session.pairingSessionId,
      registrationId: registration.registrationId,
      deviceId: device.deviceId,
      accessType,
      accessDurationHours,
      claimDisposition: "created" as const
    };
  });
}
