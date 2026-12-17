import { config } from "./admin-prod-src-config.js";
import { t } from "./admin-prod-src-i18n.js";
import { pool } from "./admin-prod-src-db.js";
import { historyQuery } from "./admin-prod-src-history-query.js";

export type QrAccessType = "day" | "holiday";
export type RegistrationMethod = "email" | "qr" | "sms";
export type QrTokenStatus =
  | "available"
  | "reserved"
  | "consumed"
  | "failed"
  | "expired"
  | "revoked"
  | "replaced"
  | "pending"
  | "verified"
  | "active"
  | "cancelled";

export type IssuedQr = {
  tokenId: number;
  accessType: QrAccessType;
  accessDurationHours: number;
  displayLabel: string;
  hostGuestName: string | null;
  rawToken: string;
  expiresAt: string;
};

export type SmsChallengeDetails = {
  challengeId: string;
  deviceId: number;
  status: "pending" | "consumed" | "expired" | "cancelled" | "locked";
  dispatchStatus: "pending" | "accepted" | "rejected" | "outcome_unknown";
  expiresAt: string;
  attemptsRemaining: number;
  purpose: "initial_registration" | "additional_device";
};

export type QrLifecycle = {
  historyId: string;
  tokenId: number | null;
  registrationId: number | null;
  method: RegistrationMethod;
  fullName: string | null;
  hostGuestName: string | null;
  email: string | null;
  phone: string | null;
  accessType: QrAccessType;
  accessDurationHours: number;
  displayLabel: string;
  tokenStatus: string;
  tokenCreatedAt: string;
  tokenExpiresAt: string | null;
  accessExpiresAt: string | null;
  /** 30-day request of a self-service guest: pending (to decide), approved, rejected or none. */
  holidayRequest: "pending" | "approved" | "rejected" | null;
  reservedAt: string | null;
  reservationExpiresAt: string | null;
  consumedAt: string | null;
  failedAt: string | null;
  replacementTokenId: number | null;
  pairingSessionId: number | null;
  pairingSessionStatus: string | null;
  pairingCreatedAt: string | null;
  pairingExpiresAt: string | null;
  attemptCount: number | null;
  maxAttempts: number | null;
  claimedAt: string | null;
  pairingFailedAt: string | null;
  claimedClientMac: string | null;
  claimedClientIp: string | null;
  claimedRegistrationId: number | null;
  claimedDeviceId: number | null;
  smsChallenge: SmsChallengeDetails | null;
};

export type QrHistoryFilter = {
  accessType?: QrAccessType;
  status?: string;
  method?: RegistrationMethod;
  query?: string;
  limit?: number;
};

type UnifiedHistoryRow = {
  holiday_requested_at: Date | null;
  holiday_decision: string | null;
  registration_is_holiday_guest: boolean | null;
  sms_challenge: SmsChallengeDetails | null;
  effective_confirmation_expires_at: Date | null;
  effective_registration_id: number | null;
  effective_full_name: string | null;
  effective_email: string | null;
  effective_phone: string | null;
  effective_access_expires_at: Date | null;
  effective_token_status: string;
  history_id: string;
  token_id: number | null;
  registration_id: number | null;
  registration_method: RegistrationMethod;
  full_name: string | null;
  host_guest_name: string | null;
  email: string | null;
  phone: string | null;
  access_type: QrAccessType;
  access_duration_hours: number;
  display_label: string;
  token_status: string;
  created_at: Date;
  expires_at: Date | null;
  reserved_at: Date | null;
  reservation_expires_at: Date | null;
  consumed_at: Date | null;
  failed_at: Date | null;
  replacement_token_id: number | null;
  pairing_session_id: number | null;
  pairing_session_status: string | null;
  pairing_created_at: Date | null;
  pairing_expires_at: Date | null;
  attempt_count: number | null;
  max_attempts: number | null;
  claimed_at: Date | null;
  pairing_failed_at: Date | null;
  claimed_client_mac: string | null;
  claimed_client_ip: string | null;
  claimed_registration_id: number | null;
  claimed_device_id: number | null;
};

function assertAccessType(value: string): asserts value is QrAccessType {
  if (value !== "day" && value !== "holiday") {
    throw new Error("Unsupported QR access type.");
  }
}

function dateToIso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

function mapUnifiedRow(row: UnifiedHistoryRow): QrLifecycle {
  return {
    historyId: row.history_id,
    tokenId: row.token_id,
    registrationId: row.effective_registration_id,
    method: row.registration_method || "email",
    fullName: row.effective_registration_id ? row.effective_full_name : row.host_guest_name,
    hostGuestName: row.effective_registration_id ? row.effective_full_name : row.host_guest_name,
    email: row.effective_email,
    phone: row.effective_phone,
    accessType: row.access_type,
    accessDurationHours: row.access_duration_hours,
    displayLabel: row.access_type === "day" ? t("html.day_guest") : t("html.holiday_guest"),
    tokenStatus: row.effective_token_status,
    tokenCreatedAt: row.created_at ? row.created_at.toISOString() : new Date().toISOString(),
    tokenExpiresAt: dateToIso(row.effective_confirmation_expires_at),
    smsChallenge: row.registration_method === "sms" ? row.sms_challenge : null,
    accessExpiresAt: dateToIso(row.effective_access_expires_at),
    holidayRequest: !row.holiday_requested_at ? null
      : row.holiday_decision === "approved" || row.holiday_decision === "rejected" ? row.holiday_decision
      : row.registration_is_holiday_guest ? "approved" : "pending",
    reservedAt: dateToIso(row.reserved_at),
    reservationExpiresAt: dateToIso(row.reservation_expires_at),
    consumedAt: dateToIso(row.consumed_at),
    failedAt: dateToIso(row.failed_at),
    replacementTokenId: row.replacement_token_id,
    pairingSessionId: row.pairing_session_id,
    pairingSessionStatus: row.pairing_session_status,
    pairingCreatedAt: dateToIso(row.pairing_created_at),
    pairingExpiresAt: dateToIso(row.pairing_expires_at),
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    claimedAt: dateToIso(row.claimed_at),
    pairingFailedAt: dateToIso(row.pairing_failed_at),
    claimedClientMac: row.claimed_client_mac,
    claimedClientIp: row.claimed_client_ip,
    claimedRegistrationId: row.claimed_registration_id,
    claimedDeviceId: row.claimed_device_id
  };
}

export async function issueQr(
  accessType: QrAccessType,
  hostGuestName: string | null
): Promise<IssuedQr> {
  assertAccessType(accessType);

  const result = await pool.query<{
    token_id: number;
    access_type: QrAccessType;
    access_duration_hours: number;
    display_label: string;
    host_guest_name: string | null;
    raw_token: string;
    expires_at: Date;
  }>(
    `SELECT token_id, access_type, access_duration_hours, display_label, host_guest_name, raw_token, expires_at
     FROM guest_portal_admin.issue_qr_access_token(
       $1::text,
       $2::integer,
       $3::text
     )`,
    [accessType, config.qr.tokenTtlMinutes, hostGuestName]
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error("QR token issuance returned no row.");
  }

  return {
    tokenId: row.token_id,
    accessType: row.access_type,
    accessDurationHours: row.access_duration_hours,
    displayLabel: row.access_type === "day" ? t("html.day_guest") : t("html.holiday_guest"),
    hostGuestName: row.host_guest_name,
    rawToken: row.raw_token,
    expiresAt: row.expires_at.toISOString()
  };
}

export async function getLatestLifecycle(accessType: QrAccessType): Promise<QrLifecycle | null> {
  assertAccessType(accessType);

  const result = await pool.query<UnifiedHistoryRow>(
    `${historyQuery} SELECT * FROM history
     WHERE access_type = $1 AND registration_method = 'qr'
     ORDER BY created_at DESC, token_id DESC
     LIMIT 1`,
    [accessType]
  );

  const row = result.rows[0];
  return row ? mapUnifiedRow(row) : null;
}

export async function getLifecycleByTokenId(tokenId: number): Promise<QrLifecycle | null> {
  if (!Number.isSafeInteger(tokenId) || tokenId < 1) {
    throw new Error("Invalid QR token ID.");
  }

  const result = await pool.query<UnifiedHistoryRow>(
    `${historyQuery} SELECT * FROM history
     WHERE token_id = $1
     LIMIT 1`,
    [tokenId]
  );

  const row = result.rows[0];
  return row ? mapUnifiedRow(row) : null;
}

export async function updateQrHostGuestName(
  tokenId: number,
  hostGuestName: string | null
): Promise<QrLifecycle | null> {
  if (!Number.isSafeInteger(tokenId) || tokenId < 1) {
    throw new Error("Invalid QR token ID.");
  }

  if (hostGuestName !== null && typeof hostGuestName !== "string") {
    throw new Error("Name must be text or null.");
  }
  const normalized = hostGuestName?.trim() || null;
  if (normalized !== null && normalized.length > 80) {
    throw new Error("Name must not exceed 80 characters.");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",
      [`guest-portal:qr-access-token:${tokenId}`]);
    const target = await client.query<{ consumed_registration_id: number | null }>(
      "SELECT consumed_registration_id FROM public.qr_access_tokens WHERE id = $1 FOR UPDATE",
      [tokenId]
    );
    if (target.rows.length !== 1) {
      await client.query("ROLLBACK");
      return null;
    }
    const registrationId = target.rows[0].consumed_registration_id;
    const result = registrationId !== null
      ? await client.query(
          "UPDATE public.registrations SET full_name = $2, updated_at = NOW() WHERE id = $1",
          [registrationId, normalized])
      : await client.query(
          "UPDATE public.qr_access_tokens SET host_guest_name = $2, updated_at = NOW() WHERE id = $1",
          [tokenId, normalized]);
    if (result.rowCount !== 1) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return getLifecycleByTokenId(tokenId);
}

export async function updateRegistrationName(
  registrationId: number,
  name: string | null
): Promise<QrLifecycle | null> {
  if (!Number.isSafeInteger(registrationId) || registrationId < 1) {
    throw new Error("Invalid registration ID.");
  }
  if (name !== null && typeof name !== "string") {
    throw new Error("Name must be text or null.");
  }
  const normalized = name?.trim() || null;
  if (normalized !== null && normalized.length > 80) {
    throw new Error("Name must not exceed 80 characters.");
  }

  const result = await pool.query<UnifiedHistoryRow>(
    `${historyQuery}, updated_registration AS (
       UPDATE public.registrations
       SET full_name = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING id, full_name
     )
     SELECT h.*, u.full_name AS effective_full_name
     FROM history h
     JOIN updated_registration u ON u.id = h.effective_registration_id
     ORDER BY h.history_id
     LIMIT 1`,
    [registrationId, normalized]
  );
  return result.rows[0] ? mapUnifiedRow(result.rows[0]) : null;
}

export async function listQrLifecycle(filter: QrHistoryFilter = {}): Promise<QrLifecycle[]> {
  const conditions: string[] = [];
  const values: Array<string | number> = [];

  if (filter.accessType) {
    assertAccessType(filter.accessType);
    values.push(filter.accessType);
    conditions.push(`access_type = $${values.length}`);
  }

  if (filter.status) {
    values.push(filter.status);
    conditions.push(`effective_token_status = $${values.length}`);
  }

  if (filter.method) {
    values.push(filter.method);
    conditions.push(`registration_method = $${values.length}`);
  }

  const query = filter.query?.trim();
  if (query) {
    values.push(`%${query}%`);
    const placeholder = `$${values.length}`;
    conditions.push(`
      (
        CAST(token_id AS text) ILIKE ${placeholder}
        OR CAST(registration_id AS text) ILIKE ${placeholder}
        OR CAST(pairing_session_id AS text) ILIKE ${placeholder}
        OR COALESCE(CASE WHEN effective_registration_id IS NOT NULL
          THEN effective_full_name ELSE host_guest_name
        END, '') ILIKE ${placeholder}
        OR COALESCE(email, '') ILIKE ${placeholder}
        OR COALESCE(phone, '') ILIKE ${placeholder}
        OR COALESCE(claimed_client_mac, '') ILIKE ${placeholder}
        OR COALESCE(claimed_client_ip, '') ILIKE ${placeholder}
      )
    `);
  }

  const safeLimit = Math.min(Math.max(filter.limit ?? 100, 1), 250);
  values.push(safeLimit);

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await pool.query<UnifiedHistoryRow>(
    `${historyQuery} SELECT * FROM history
     ${where}
     ORDER BY created_at DESC
     LIMIT $${values.length}`,
    values
  );

  return result.rows.map(mapUnifiedRow);
}
