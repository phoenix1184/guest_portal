/**
 * Vorbereitende Read-only-Admin-Route.
 *
 * Nicht in der öffentlichen Gästeportal-App registrieren.
 * Erst über einen separaten Admin-Host mit Authentik ForwardAuth
 * als /api/admin/* bereitstellen.
 *
 * Enthält personenbezogene und interne Infrastrukturmetadaten.
 */
import type {
  FastifyBaseLogger,
  FastifyInstance
} from "fastify";
import { randomUUID } from "node:crypto";

import { config } from "../prod-src-config.js";
import { pool, sql, withTransaction } from "../db/prod-src-db-index.js";
import {
  decryptCredential,
  encryptCredential
} from "../lib/prod-src-lib-credential-crypto.js";
import {
  runWithMikrotikUserCompensation
} from "../lib/prod-src-lib-hotspot-activation-compensation.js";
import { activateGuestWithRouter } from "../lib/prod-src-lib-guest-activation-adapter.js";
import {
  MikroTikClient
} from "../lib/prod-src-lib-mikrotik-client.js";
import { completeQrPairingActivation } from "../lib/prod-src-lib-qr-pairing-completion.js";
import { validateQrHotspotHost } from "../lib/prod-src-lib-qr-host-validation.js";
import {
  sendGuestActivationNotification
} from "../lib/prod-src-lib-gotify.js";
import { t } from "../lib/prod-src-lib-i18n.js";

type ActivateHotspotAccessBody = {
  registrationId?: number;
};

type RegistrationDevice = {
  id: number;
  clientMac: string;
  status: string;
  requestType: string;
};

export type HotspotActivation = {
  status: "ok";
  message: string;
  registrationId: number;
  deviceId: number;
  clientMac: string;
  requestType: "initial" | "additional";
  mikrotikUsername: string;
  mikrotikPassword: string;
  profile: string;
  startsAt: string;
  endsAt: string;
  createdNow: boolean;
  activeDeviceCount: number;
};

export type HotspotConnection = {
  status: "ok";
  message: string;
  registrationId: number;
  deviceId: number;
  profile: string;
  startsAt: string | null;
  endsAt: string;
};

const mikrotikClient = new MikroTikClient(config.mikrotik);

function toRouterOsUptime(milliseconds: number): string {
  const safeMinutes = Math.max(
    1,
    Math.ceil(milliseconds / (60 * 1000))
  );

  const days = Math.floor(safeMinutes / (24 * 60));
  const hours = Math.floor((safeMinutes % (24 * 60)) / 60);
  const minutes = safeMinutes % 60;

  const parts: string[] = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }

  if (hours > 0) {
    parts.push(`${hours}h`);
  }

  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes}m`);
  }

  return parts.join("");
}

function normalizeRequestType(value: string): "initial" | "additional" {
  return value === "additional"
    ? "additional"
    : "initial";
}

async function getRegistrationDevice(
  registrationId: number,
  deviceId?: number
): Promise<RegistrationDevice> {
  const device = (await pool.query<RegistrationDevice>(
    deviceId
      ? `SELECT id, client_mac AS "clientMac", status, request_type AS "requestType"
         FROM registration_devices WHERE id = $1 AND registration_id = $2
         ORDER BY id DESC LIMIT 1`
      : `SELECT id, client_mac AS "clientMac", status, request_type AS "requestType"
         FROM registration_devices WHERE registration_id = $1 AND request_type = 'initial'
         ORDER BY id DESC LIMIT 1`,
    deviceId ? [deviceId, registrationId] : [registrationId]
  )).rows[0];

  if (!device) {
    throw new Error(
      t("msg.no_matching_device_was_found_registration")
    );
  }

  return device;
}

export async function activateHotspotAccess(
  registrationId: number,
  deviceId?: number,
  logger?: FastifyBaseLogger
): Promise<HotspotActivation> {
  const registration = (await pool.query<{
    id: number; email: string | null; registrationMethod: string; status: string;
    accessDurationHours: number; isHolidayGuest: boolean;
  }>(
    `SELECT id, email, registration_method AS "registrationMethod", status,
            access_duration_hours AS "accessDurationHours", is_holiday_guest AS "isHolidayGuest"
     FROM registrations WHERE id = $1 LIMIT 1`,
    [registrationId]
  )).rows[0];

  if (!registration) {
    throw new Error(t("msg.registration_not_found"));
  }

  if (registration.status !== "verified") {
    throw new Error(t("msg.guest_access_has_not_been_confirmed"));
  }

  const device = await getRegistrationDevice(
    registrationId,
    deviceId
  );

  const requestType = normalizeRequestType(device.requestType);

  if (
    device.status !== "verified" &&
    device.status !== "active"
  ) {
    throw new Error(
      t("msg.device_has_not_been_confirmed_yet")
    );
  }

  const now = new Date();

  return withTransaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [registrationId]);

    const denial = await tx.query(sql`
      SELECT r.access_revoked_at, r.status AS registration_status,
             d.status AS device_status, d.client_mac
      FROM public.registrations r
      JOIN public.registration_devices d ON d.registration_id=r.id
      WHERE r.id=${registrationId} AND d.id=${device.id}
      FOR UPDATE OF r,d
    `);
    if (!denial.rows.length || denial.rows[0].access_revoked_at !== null) {
      throw new Error(t("msg.guest_wi_fi_access_has_been"));
    }
    const current = denial.rows[0];
    if (current.registration_status !== "verified" ||
        !["verified", "active"].includes(String(current.device_status)) ||
        current.client_mac !== device.clientMac) {
      throw new Error(t("msg.device_no_longer_confirmed_activation"));
    }
    await validateQrHotspotHost({
      clientMac: device.clientMac,
      guestNetworkCidr: config.qr.guestNetworkCidr,
      mikrotikClient
    });

    const existing = (await tx.query<{
      registrationId: number; deviceId: number | null; mikrotikUsername: string;
      passwordCiphertext: string | null; passwordIv: string | null; passwordTag: string | null;
      profile: string; startsAt: Date; endsAt: Date; active: boolean;
    }>(
      `SELECT registration_id AS "registrationId", device_id AS "deviceId",
              mikrotik_username AS "mikrotikUsername", password_ciphertext AS "passwordCiphertext",
              password_iv AS "passwordIv", password_tag AS "passwordTag", profile,
              starts_at AS "startsAt", ends_at AS "endsAt", active
       FROM hotspot_logins
       WHERE registration_id = $1 AND device_id = $2 AND active = true
       ORDER BY id DESC LIMIT 1`,
      [registrationId, device.id]
    )).rows[0];

    if (existing) {
      if (existing.endsAt <= now) {
        throw new Error(
          t("msg.guest_wi_fi_access_has_expired")
        );
      }

      if (
        !existing.passwordCiphertext ||
        !existing.passwordIv ||
        !existing.passwordTag
      ) {
        throw new Error(
          t("msg.hotspot_access_has_no_recoverable_password")
        );
      }

      const activeDeviceCountRows = (await tx.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM registration_devices WHERE registration_id = $1 AND status = 'active'",
        [registrationId]
      )).rows;

      const activeDeviceCount =
        activeDeviceCountRows[0]?.count ?? 0;

      return {
        status: "ok" as const,
        message: t("msg.existing_hotspot_access_restored"),
        registrationId: existing.registrationId,
        deviceId: device.id,
        clientMac: device.clientMac,
        requestType,
        mikrotikUsername: existing.mikrotikUsername,
        mikrotikPassword: decryptCredential({
          ciphertext: existing.passwordCiphertext,
          iv: existing.passwordIv,
          tag: existing.passwordTag
        }),
        profile: existing.profile,
        startsAt: existing.startsAt.toISOString(),
        endsAt: existing.endsAt.toISOString(),
        createdNow: false,
        activeDeviceCount
      };
    }

    const eligibility = await tx.query(sql`
      SELECT d.id FROM public.registration_devices d
      JOIN public.registrations r ON r.id=d.registration_id
      WHERE d.id=${device.id} AND r.id=${registrationId}
        AND d.status='verified' AND r.status='verified'
        AND r.access_revoked_at IS NULL
        AND d.verified_at + make_interval(
          mins => ${config.access.verifiedActivationTtlMinutes}::integer
        ) > clock_timestamp()
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND NOT EXISTS (
          SELECT 1 FROM public.hotspot_logins device_access
          WHERE device_access.registration_id=r.id AND device_access.device_id=d.id
        )
        AND (NOT EXISTS (
          SELECT 1 FROM public.hotspot_logins prior_access WHERE prior_access.registration_id=r.id
        ) OR EXISTS (
          SELECT 1 FROM public.hotspot_logins current_access
          WHERE current_access.registration_id=r.id
            AND current_access.active=true AND current_access.ends_at>clock_timestamp()
        ))
    `);
    if (!eligibility.rows.length) {
      throw new Error(t("msg.device_confirmation_related_access_no_longer"));
    }

    const sharedAccessRows = (await tx.query<{ startsAt: Date; endsAt: Date }>(
      `SELECT starts_at AS "startsAt", ends_at AS "endsAt" FROM hotspot_logins
       WHERE registration_id = $1 AND active = true AND ends_at > $2
       ORDER BY ends_at DESC LIMIT 1`,
      [registrationId, now]
    )).rows;

    const sharedAccess = sharedAccessRows[0];

    if (requestType === "additional" && !sharedAccess) {
      throw new Error(
        t("msg.existing_guest_wi_fi_access_no")
      );
    }

    const activeDeviceCountRows = (await tx.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM registration_devices WHERE registration_id = $1 AND status = 'active'",
      [registrationId]
    )).rows;

    const activeDeviceCountBefore =
      activeDeviceCountRows[0]?.count ?? 0;

    if (
      config.access.maxDevicesPerAccess > 0 &&
      activeDeviceCountBefore >=
        config.access.maxDevicesPerAccess
    ) {
      throw new Error(
        t("msg.maximum_number_additional_devices_guest_wi")
      );
    }

    const startsAt = sharedAccess?.startsAt ?? now;

    const endsAt = sharedAccess?.endsAt ?? new Date(
      now.getTime() +
        registration.accessDurationHours * 60 * 60 * 1000
    );

    const remainingMilliseconds = endsAt.getTime() - now.getTime();

    if (remainingMilliseconds <= 0) {
      throw new Error(
        t("msg.guest_wi_fi_access_has_expired")
      );
    }

    const username =
      `guest-${registration.id}-${device.id}-` +
      randomUUID().slice(0, 8);

    const password = randomUUID()
      .replace(/-/g, "")
      .slice(0, 12);

    const profile = registration.isHolidayGuest
      ? "holiday"
      : config.mikrotik.hotspotProfile;

    const encrypted = encryptCredential(password);

    return runWithMikrotikUserCompensation({
      context: {
        registrationId: registration.id,
        deviceId: device.id
      },
      createRouterUser: async () =>
        mikrotikClient.createHotspotUser({
          username,
          password,
          profile,
          comment:
            `guest-portal registration ${registration.id} ` +
            `device ${device.id} method ${registration.registrationMethod}`
        }),
      persistAccess: async (routerUser) => {
        await tx.query(
          `INSERT INTO hotspot_logins
             (registration_id, device_id, mikrotik_username, mikrotik_user_id, password_ciphertext,
              password_iv, password_tag, profile, login_method, active, starts_at, ends_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, $11)`,
          [registration.id, device.id, routerUser.username, routerUser.id, encrypted.ciphertext,
            encrypted.iv, encrypted.tag, profile,
            requestType === "additional"
              ? "additional_device"
              : registration.registrationMethod === "qr"
                ? "qr_pairing"
                : registration.registrationMethod === "sms"
                  ? "sms_otp"
                  : "email_otp",
            startsAt, endsAt]
        );

        await tx.query(
          `UPDATE registration_devices
           SET status = 'active', verified_at = $2, activated_at = $2, updated_at = $2 WHERE id = $1`,
          [device.id, now]
        );

        return {
          status: "ok" as const,
          message: t("msg.hotspot_access_activated"),
          registrationId: registration.id,
          deviceId: device.id,
          clientMac: device.clientMac,
          requestType,
          mikrotikUsername: routerUser.username,
          mikrotikPassword: password,
          profile,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          createdNow: true,
          activeDeviceCount: activeDeviceCountBefore + 1
        };
      },
      deleteRouterUser: mikrotikClient.deleteHotspotUser.bind(
        mikrotikClient
      ),
      logger
    });
  });
}

export async function activateAndLoginHotspotAccess(
  registrationId: number,
  logger?: FastifyBaseLogger,
  deviceId?: number
): Promise<HotspotConnection> {
  const registration = (await pool.query<{
    id: number; email: string | null; fullName: string | null; registrationMethod: string;
    isHolidayGuest: boolean; accessDurationHours: number; holidayRequestedAt: Date | null;
    holidayDecision: string | null;
  }>(
    `SELECT id, email, full_name AS "fullName", registration_method AS "registrationMethod",
            is_holiday_guest AS "isHolidayGuest", access_duration_hours AS "accessDurationHours",
            holiday_requested_at AS "holidayRequestedAt", holiday_decision AS "holidayDecision"
     FROM registrations WHERE id = $1 LIMIT 1`,
    [registrationId]
  )).rows[0];

  if (!registration) {
    throw new Error(t("msg.registration_not_found"));
  }

  const device = await getRegistrationDevice(registrationId, deviceId);
  await validateQrHotspotHost({
    clientMac: device.clientMac,
    guestNetworkCidr: config.qr.guestNetworkCidr,
    mikrotikClient
  });
  const transport = mikrotikClient.guestActivationTransport();
  let clientIp: string | null = null;
  let createdNow = false;
  let activation: Awaited<ReturnType<typeof activateGuestWithRouter>>;
  try {
    activation = await activateGuestWithRouter(registrationId, device.id, {
    lookup: transport.lookup,
    create: async (input) => {
      const account = await transport.create(input);
      createdNow = true;
      return account;
    },
    login: async (input) => {
      clientIp = await mikrotikClient.loginHotspotClient(input);
    }
    }, device.clientMac);
  } catch (error) {
    try {
      const allowed = new Set(['IMPORTED_ACCESS_NOT_AUTHORIZED','IMPORTED_ACCESS_BUSY','IMPORTED_ACCESS_REQUIRES_REVIEW','IMPORTED_ACCESS_CHANGED','IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE','IMPORTED_ACCESS_RESUME_UNCONFIRMED','ROUTER_IDENTITY_MISMATCH','ACTIVATION_NOT_AUTHORIZED','EXISTING_ACTIVATION_REQUIRES_REVIEW','ACTIVATION_OPERATION_UNAVAILABLE','INVALID_ACTIVATION_WINDOW','STALE_ACTIVATION_CLAIM']);
      const reason: unknown = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
      const code: unknown = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
      const databaseCode = typeof code === 'string' && ['42501','42P01','42703','55P03','57014','08006'].includes(code) ? code : null;
      logger?.warn({ event: 'guest_activation_or_resume_failed', registrationId, deviceId: device.id, registrationMethod: registration.registrationMethod, phase: 'activation_or_resume', reason: typeof reason === 'string' && allowed.has(reason) ? reason : 'ACTIVATION_UNCONFIRMED', databaseCode, outcome: 'unconfirmed' }, 'Guest activation or resume failed');
    } catch { /* Diagnostics must not replace the original failure. */ }
    throw error;
  }
  if (activation.status !== "ok") {
    throw new Error("ACTIVATION_NOT_CLAIMED");
  }
  const activeDeviceCounts = (await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM registration_devices WHERE registration_id = $1 AND status = 'active'",
    [registrationId]
  )).rows;
  const hotspot = {
    ...activation.connection,
    clientMac: device.clientMac,
    requestType: normalizeRequestType(device.requestType),
    createdNow,
    activeDeviceCount: activeDeviceCounts[0]?.count ?? 0
  };

  if (registration.registrationMethod === "qr") {
    const pairings = await pool.query(sql`
      SELECT s.id AS "pairingSessionId", t.id AS "qrAccessTokenId", t.access_type AS "accessType"
      FROM public.qr_pairing_sessions s
      JOIN public.qr_access_tokens t ON t.id=s.qr_access_token_id
      JOIN public.registrations r ON r.id=s.claimed_registration_id
      JOIN public.registration_devices d ON d.id=s.claimed_device_id AND d.registration_id=r.id
      WHERE r.id=${registrationId} AND d.id=${hotspot.deviceId}
        AND r.registration_method='qr' AND r.status='verified' AND r.access_revoked_at IS NULL
        AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
        AND s.status='claimed' AND s.claimed_client_mac=d.client_mac
        AND d.status='active' AND d.client_mac=${hotspot.clientMac}
        AND t.status='consumed' AND t.consumed_registration_id=r.id AND t.consumed_device_id=d.id
        AND EXISTS (SELECT 1 FROM public.hotspot_logins h
          WHERE h.registration_id=r.id AND h.device_id=d.id AND h.active=true AND h.ends_at>clock_timestamp())
      LIMIT 2
    `);
    const pairing = pairings.rows[0];
    if (pairings.rows.length !== 1 || !pairing ||
        typeof pairing.pairingSessionId !== "number" || typeof pairing.qrAccessTokenId !== "number" ||
        (pairing.accessType !== "day" && pairing.accessType !== "holiday")) {
      throw new Error("QR completion could not be assigned unambiguously to the activated device.");
    }
    await completeQrPairingActivation({
      pairingSessionId: pairing.pairingSessionId,
      qrAccessTokenId: pairing.qrAccessTokenId,
      registrationId, deviceId: hotspot.deviceId, accessType: pairing.accessType
    });
  }

  logger?.debug({
    event: "guest_hotspot_login_details",
    registrationId: registration.id, deviceId: hotspot.deviceId,
    clientIp, clientMac: hotspot.clientMac, fullName: registration.fullName
  }, "Guest hotspot login diagnostic details");

  logger?.debug(
    {
      event: "guest_hotspot_login_success",
      registrationId: registration.id,
      deviceId: hotspot.deviceId,
      requestType: hotspot.requestType,
      createdNow: hotspot.createdNow,
      profile: hotspot.profile,
      endsAt: hotspot.endsAt
    },
    "Guest hotspot login successful"
  );

  if (hotspot.createdNow) {
    try {
      await sendGuestActivationNotification({
        registrationId: registration.id,
        deviceId: hotspot.deviceId,
        fullName: registration.fullName,
        email: registration.email,
        clientMac: hotspot.clientMac,
        clientIp,
        registrationMethod: registration.registrationMethod,
        isHolidayGuest: registration.isHolidayGuest,
        accessDurationHours: registration.accessDurationHours,
        holidayRequested: registration.holidayRequestedAt != null && registration.holidayDecision == null &&
          !registration.isHolidayGuest,
        requestType: hotspot.requestType,
        activeDeviceCount: hotspot.activeDeviceCount,
        maxDevices: config.access.maxDevicesPerAccess,
        activatedAt: new Date(),
        endsAt: new Date(hotspot.endsAt)
      });

      logger?.debug(
        {
          event: "guest_activation_notification_sent",
          registrationId: registration.id,
          deviceId: hotspot.deviceId,
          requestType: hotspot.requestType,
          registrationMethod: registration.registrationMethod
        },
        "Guest activation notification sent"
      );
    } catch (error) {
      logger?.warn(
        {
          event: "guest_activation_notification_failed",
          registrationId: registration.id,
          deviceId: hotspot.deviceId,
          requestType: hotspot.requestType,
          registrationMethod: registration.registrationMethod,
          err: error
        },
        "Guest activation notification failed"
      );
    }
  }

  const event = hotspot.requestType === "additional"
    ? "guest_additional_device_approved"
    : "guest_access_activated";

  logger?.info(
    {
      event,
      registrationId: registration.id,
      deviceId: hotspot.deviceId,
      deviceCount: hotspot.activeDeviceCount,
      maxDevices: config.access.maxDevicesPerAccess,
      endsAt: hotspot.endsAt
    },
    "Guest access activated"
  );

  return {
    status: "ok",
    message: t("msg.wi_fi_access_activated"),
    registrationId: hotspot.registrationId,
    deviceId: hotspot.deviceId,
    profile: hotspot.profile,
    startsAt: hotspot.startsAt,
    endsAt: hotspot.endsAt
  };
}

export async function activateHotspotAccessRoutes(
  app: FastifyInstance
) {
  app.post<{ Body: ActivateHotspotAccessBody }>(
    "/activate-hotspot-access",
    async (request, reply) => {
      const registrationId = request.body?.registrationId;

      if (!registrationId || !Number.isInteger(registrationId)) {
        return reply.status(400).send({
          status: "error",
          message: t("msg.registrationid_required")
        });
      }

      try {
        const result = await activateAndLoginHotspotAccess(
          registrationId,
          request.log
        );

        return reply.status(200).send(result);
      } catch (error) {
        request.log.error(
          {
            event: "guest_access_activation_failed",
            registrationId,
            err: error
          },
          "Guest access activation failed"
        );

        return reply.status(502).send({
          status: "error",
          message: t("msg.wi_fi_access_could_not_activated")
        });
      }
    }
  );
}
