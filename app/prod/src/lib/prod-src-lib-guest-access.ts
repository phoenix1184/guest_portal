import type { FastifyBaseLogger } from "fastify";
import { config } from "../prod-src-config.js";
import { pool, withTransaction } from "../db/prod-src-db-index.js";
import { t } from "./prod-src-lib-i18n.js";

export type DeviceRequestType =
  | "initial"
  | "additional";

export type ActiveAccess = {
  registrationId: number;
  email: string;
  fullName: string | null;
  phone: string | null;
  registrationMethod: string;
  isHolidayGuest: boolean;
  accessDurationHours: number;
  verifiedAt: Date | null;
  endsAt: Date;
};

export type ActiveDevice = {
  registrationId: number;
  deviceId: number;
  clientMac: string;
  email: string | null;
  endsAt: Date;
};

export type PendingDevice = {
  registrationId: number;
  deviceId: number;
  clientMac: string;
  email: string;
  requestType: DeviceRequestType;
  otpId: number;
  otpExpiresAt: Date;
};

export type DeviceLimitStatus = {
  activeDeviceCount: number;
  remainingDeviceSlots: number | null;
};

const deviceLimitReachedMessage =
  () => t("msg.maximum_number_additional_devices_guest_wi");

export function normalizeMac(value?: string): string | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim().toUpperCase();

  return /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(normalized)
    ? normalized
    : null;
}

export function normalizeEmail(value?: string): string | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim().toLowerCase();

  return normalized ? normalized : null;
}

export function getClientIp(
  request: {
    ip?: string;
  }
): string | null {
  const ip = request.ip?.trim();

  return ip || null;
}

export function calculateRemainingDeviceSlots(
  maxDevices: number,
  activeDeviceCount: number
): number | null {
  if (maxDevices <= 0) {
    return null;
  }

  return Math.max(
    0,
    maxDevices - Math.max(0, activeDeviceCount)
  );
}

export function assertDeviceLimit(
  maxDevices: number,
  activeDeviceCount: number
): DeviceLimitStatus {
  const normalizedActiveDeviceCount = Math.max(
    0,
    activeDeviceCount
  );
  const remainingDeviceSlots =
    calculateRemainingDeviceSlots(
      maxDevices,
      normalizedActiveDeviceCount
    );

  if (
    maxDevices > 0 &&
    normalizedActiveDeviceCount >= maxDevices
  ) {
    throw new Error(deviceLimitReachedMessage());
  }

  return {
    activeDeviceCount: normalizedActiveDeviceCount,
    remainingDeviceSlots
  };
}

export async function findActiveAccessByEmail(
  email: string,
  now = new Date()
): Promise<ActiveAccess | null> {
  const row = (await pool.query<Omit<ActiveAccess, "email"> & { email: string | null }>(
    `SELECT r.id AS "registrationId", r.email, r.full_name AS "fullName", r.phone,
            r.registration_method AS "registrationMethod", r.is_holiday_guest AS "isHolidayGuest",
            r.access_duration_hours AS "accessDurationHours", r.verified_at AS "verifiedAt",
            h.ends_at AS "endsAt"
     FROM registrations r
     JOIN hotspot_logins h ON h.registration_id = r.id AND h.active = true
     WHERE r.email = $1 AND r.status = 'verified' AND h.ends_at > $2
     ORDER BY h.ends_at DESC LIMIT 1`,
    [email, now]
  )).rows[0];

  if (!row || row.email === null) {
    return null;
  }

  return {
    ...row,
    email: row.email
  };
}

export async function findActiveDeviceByMac(
  clientMac: string,
  now = new Date()
): Promise<ActiveDevice | null> {
  const result = await pool.query<ActiveDevice>(
    `SELECT r.id AS "registrationId", d.id AS "deviceId", d.client_mac AS "clientMac",
            r.email, h.ends_at AS "endsAt"
     FROM registration_devices d
     JOIN registrations r ON d.registration_id = r.id
     JOIN hotspot_logins h ON h.registration_id = r.id AND h.device_id = d.id AND h.active = true
     WHERE d.client_mac = $1 AND d.status = 'active' AND r.status = 'verified' AND h.ends_at > $2
     ORDER BY h.ends_at DESC LIMIT 1`,
    [clientMac, now]
  );
  return result.rows[0] ?? null;
}

export async function findVerifiedDeviceByMac(
  clientMac: string,
  now = new Date()
): Promise<Pick<ActiveDevice, "registrationId" | "deviceId" | "clientMac"> | null> {
  const verifiedAfter = new Date(
    now.getTime() - config.access.verifiedActivationTtlMinutes * 60_000
  );
  const result = await pool.query<Pick<ActiveDevice, "registrationId" | "deviceId" | "clientMac">>(
    `SELECT r.id AS "registrationId", d.id AS "deviceId", d.client_mac AS "clientMac"
     FROM registration_devices d
     JOIN registrations r ON d.registration_id = r.id
     WHERE d.client_mac = $1 AND d.status = 'verified' AND r.status = 'verified'
       AND d.verified_at > $2
       AND r.access_revoked_at IS NULL
       AND r.registration_method IN ('email', 'sms')
       AND (r.expires_at IS NULL OR r.expires_at > $3)
       AND NOT EXISTS (
         SELECT 1 FROM public.hotspot_logins existing_device_login
         WHERE existing_device_login.registration_id = r.id
           AND existing_device_login.device_id = d.id
       )
       AND (NOT EXISTS (
         SELECT 1 FROM public.hotspot_logins prior_access
         WHERE prior_access.registration_id = r.id
       ) OR EXISTS (
         SELECT 1 FROM public.hotspot_logins current_access
         WHERE current_access.registration_id = r.id
           AND current_access.active = true AND current_access.ends_at > $3
       ))
     ORDER BY d.verified_at DESC, d.id DESC LIMIT 1`,
    [clientMac, verifiedAfter, now]
  );
  return result.rows[0] ?? null;
}

export async function findPendingDeviceByMac(
  clientMac: string,
  now = new Date()
): Promise<PendingDevice | null> {
  const pending = (await pool.query<Omit<PendingDevice, "requestType"> & { requestType: string }>(
    `SELECT r.id AS "registrationId", d.id AS "deviceId", d.client_mac AS "clientMac",
            o.email, d.request_type AS "requestType", o.id AS "otpId", o.expires_at AS "otpExpiresAt"
     FROM registration_devices d
     JOIN registrations r ON d.registration_id = r.id
     JOIN email_otps o ON o.registration_id = r.id AND o.device_id = d.id
                      AND o.consumed = false AND o.expires_at > $2
     WHERE d.client_mac = $1 AND d.status = 'pending'
     ORDER BY o.created_at DESC LIMIT 1`,
    [clientMac, now]
  )).rows[0];

  if (!pending) {
    return null;
  }

  return {
    registrationId: pending.registrationId,
    deviceId: pending.deviceId,
    clientMac: pending.clientMac,
    email: pending.email,
    requestType:
      pending.requestType === "additional"
        ? "additional"
        : "initial",
    otpId: pending.otpId,
    otpExpiresAt: pending.otpExpiresAt
  };
}

export async function countActiveDevices(
  registrationId: number
): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM registration_devices
     WHERE registration_id = $1 AND status = 'active'`,
    [registrationId]
  );

  return result.rows[0]?.count ?? 0;
}

export async function getRemainingDeviceSlots(
  registrationId: number
): Promise<number | null> {
  const activeDeviceCount = await countActiveDevices(
    registrationId
  );

  return calculateRemainingDeviceSlots(
    config.access.maxDevicesPerAccess,
    activeDeviceCount
  );
}

export async function assertDeviceLimitAvailable(
  registrationId: number
): Promise<DeviceLimitStatus> {
  const activeDeviceCount = await countActiveDevices(
    registrationId
  );

  return assertDeviceLimit(
    config.access.maxDevicesPerAccess,
    activeDeviceCount
  );
}

export async function findDeviceForRegistration(
  registrationId: number,
  clientMac: string
): Promise<{
  id: number;
  status: string;
  requestType: string;
} | null> {
  const result = await pool.query<{ id: number; status: string; requestType: string }>(
    `SELECT id, status, request_type AS "requestType" FROM registration_devices
     WHERE registration_id = $1 AND client_mac = $2 LIMIT 1`,
    [registrationId, clientMac]
  );

  return result.rows[0] ?? null;
}

export async function createOrReusePendingDevice(input: {
  registrationId: number;
  clientMac: string;
  requestType: DeviceRequestType;
  clientIp: string | null;
}): Promise<{
  deviceId: number;
  createdNow: boolean;
}> {
  const existing = await findDeviceForRegistration(
    input.registrationId,
    input.clientMac
  );

  const now = new Date();

  if (existing) {
    if (existing.status === "active") {
      return {
        deviceId: existing.id,
        createdNow: false
      };
    }

    await pool.query(
      `UPDATE registration_devices
       SET status = 'pending', request_type = $2, requested_at = $3, last_ip = $4, updated_at = $3
       WHERE id = $1`,
      [existing.id, input.requestType, now, input.clientIp]
    );

    return {
      deviceId: existing.id,
      createdNow: false
    };
  }

  const device = (await pool.query<{ id: number }>(
    `INSERT INTO registration_devices (registration_id, client_mac, status, request_type, requested_at, last_ip)
     VALUES ($1, $2, 'pending', $3, $4, $5) RETURNING id`,
    [input.registrationId, input.clientMac, input.requestType, now, input.clientIp]
  )).rows[0];

  if (!device) {
    throw new Error(
      t("msg.device_request_could_not_created")
    );
  }

  return {
    deviceId: device.id,
    createdNow: true
  };
}

export async function invalidateOpenOtpsForDevice(
  deviceId: number,
  now = new Date()
): Promise<void> {
  await withTransaction(async (tx) => {
    const device = (await tx.query<{ registrationId: number }>(
      `SELECT registration_id AS "registrationId" FROM registration_devices WHERE id = $1 LIMIT 1`,
      [deviceId]
    )).rows[0];
    if (!device) throw new Error(t("msg.device_request_not_found"));
    await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [device.registrationId]);
    await tx.query(
      `UPDATE email_otps
       SET consumed = true, consumed_at = $2, verify_token_hash = NULL, expires_at = $3
       WHERE device_id = $1`,
      [deviceId, now, new Date(0)]
    );
  });
}

export async function markDeviceActive(
  deviceId: number,
  clientIp: string | null
): Promise<void> {
  const now = new Date();

  await pool.query(
    `UPDATE registration_devices
     SET status = 'active', verified_at = $2, activated_at = $2, last_ip = $3, updated_at = $2
     WHERE id = $1`,
    [deviceId, now, clientIp]
  );
}

export async function markDeviceVerificationPending(
  deviceId: number,
  clientIp: string | null
): Promise<void> {
  const now = new Date();

  await pool.query(
    `UPDATE registration_devices SET status = 'pending', last_ip = $2, updated_at = $3 WHERE id = $1`,
    [deviceId, clientIp, now]
  );
}

export async function logDeviceLimitReached(
  logger: FastifyBaseLogger,
  input: {
    registrationId: number;
    clientMac: string;
    email: string;
    activeDeviceCount: number;
  }
): Promise<void> {
  logger.debug({
    event: "guest_additional_device_limit_details",
    registrationId: input.registrationId, clientMac: input.clientMac
  }, "Guest additional device limit diagnostic details");
  logger.warn(
    {
      event: "guest_additional_device_limit_reached",
      registrationId: input.registrationId,
      activeDeviceCount: input.activeDeviceCount,
      maxDevices: config.access.maxDevicesPerAccess
    },
    "Guest additional device limit reached"
  );
}
