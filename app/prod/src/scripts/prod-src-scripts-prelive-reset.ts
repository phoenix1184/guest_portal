import { errorCategory } from "../lib/prod-src-lib-http-errors.js";

import { config } from "../prod-src-config.js";
import { pool } from "../db/prod-src-db-index.js";
import {
  resetPreliveGuestPortalData,
  type PreliveResetCounts,
  type PreliveResetLogger,
  type PreliveResetMode,
  type PreliveRouterStateCounts
} from "../lib/prod-src-lib-prelive-reset.js";
import { MikroTikClient } from "../lib/prod-src-lib-mikrotik-client.js";

const applyConfirmation = "I_UNDERSTAND_THIS_WIPES_ALL_GUEST_PORTAL_DATA";

const standardRouterUserIds = [
  "*0"
];

function parseMode(argumentsList: string[]): PreliveResetMode {
  if (argumentsList.length === 0) {
    return "dry-run";
  }

  if (
    argumentsList.length === 3 &&
    argumentsList[0] === "--apply" &&
    argumentsList[1] === "--confirm-prelive-only" &&
    argumentsList[2] === "--confirm-all-hotspot-state"
  ) {
    if (process.env.GUEST_PORTAL_PRELIVE_RESET !== applyConfirmation) {
      throw new Error(
        "Apply mode requires GUEST_PORTAL_PRELIVE_RESET with the intended confirmation."
      );
    }

    return "apply";
  }

  throw new Error(
    "Invalid arguments. Allowed are no arguments or --apply --confirm-prelive-only --confirm-all-hotspot-state."
  );
}

function createLogger(): PreliveResetLogger {
  function write(
    level: "info" | "warn" | "error",
    object: Record<string, unknown>,
    message: string
  ): void {
    const output = JSON.stringify({
      level,
      time: new Date().toISOString(),
      ...object,
      msg: message
    });

    if (level === "error") {
      console.error(output);
      return;
    }

    console.log(output);
  }

  return {
    info(object, message) {
      write("info", object, message);
    },
    warn(object, message) {
      write("warn", object, message);
    },
    error(object, message) {
      write("error", object, message);
    }
  };
}

const resetTables = {
  registrations: "registrations",
  registration_devices: "registrationDevices",
  email_otps: "emailOtps",
  hotspot_logins: "hotspotLogins",
  qr_access_tokens: "qrAccessTokens",
  qr_pairing_sessions: "qrPairingSessions",
  admin_audit_log: "adminAuditLog",
  guest_access_extension_targets: "guestAccessExtensionTargets",
  guest_access_extensions: "guestAccessExtensions",
  guest_access_reactivation_targets: "guestAccessReactivationTargets",
  guest_access_reactivations: "guestAccessReactivations",
  guest_access_operation_targets: "guestAccessOperationTargets",
  guest_access_operations: "guestAccessOperations",
  guest_activation_operations: "guestActivationOperations",
  sms_otp_challenges: "smsOtpChallenges",
  sms_otp_security_budgets: "smsOtpSecurityBudgets",
  email_otp_security_budgets: "emailOtpSecurityBudgets",
  router_cleanup_jobs: "routerCleanupJobs",
  router_reconciliation_jobs: "routerReconciliationJobs"
} as const;

async function loadCounts(): Promise<PreliveResetCounts> {
  const result = await pool.query<Record<string, string>>(
    "SELECT " + Object.entries(resetTables).map(([table, key]) =>
      `(SELECT COUNT(*) FROM public."${table}")::text AS "${key}"`
    ).join(", ")
  );
  const row = result.rows[0];
  if (!row) throw new Error("Pre-live reset counts could not be loaded.");
  const counts: Record<string, number> = {};
  for (const key of Object.values(resetTables)) {
    const raw = row[key];
    const count = Number(raw);
    if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Pre-live reset received invalid table counts.");
    }
    counts[key] = count;
  }
  return counts as PreliveResetCounts;
}

async function loadRouterUserCandidates() {
  return (await pool.query<{ hotspotLoginId: number; mikrotikUserId: string | null; mikrotikUsername: string }>(
    `SELECT id AS "hotspotLoginId", mikrotik_user_id AS "mikrotikUserId", mikrotik_username AS "mikrotikUsername"
     FROM hotspot_logins WHERE active = true ORDER BY id`
  )).rows;
}

async function truncateDatabase(): Promise<void> {
  await pool.query(
    "TRUNCATE TABLE " + Object.keys(resetTables).map((table) => `public."${table}"`).join(", ") + " RESTART IDENTITY"
  );
  const afterCounts = await loadCounts();
  if (Object.keys(afterCounts).length !== 19 || Object.values(afterCounts).some((count) => count !== 0)) {
    console.error(JSON.stringify({event: "guest_prelive_reset_database_verification_failed", afterCounts}));
    throw new Error("Pre-live reset verification found remaining database rows.");
  }
}

async function loadRouterStateCounts(
  mikrotikClient: MikroTikClient
): Promise<PreliveRouterStateCounts> {
  const [routerUsers, activeSessions, cookies] = await Promise.all([
    mikrotikClient.listHotspotUsers(),
    mikrotikClient.listHotspotActiveSessions(),
    mikrotikClient.listHotspotCookies()
  ]);

  return {
    hotspotUsers: routerUsers.length,
    activeSessions: activeSessions.length,
    cookies: cookies.length
  };
}

async function main(): Promise<void> {
  const mode = parseMode(process.argv.slice(2));
  const logger = createLogger();
  const beforeCounts = await loadCounts();
  const candidates = await loadRouterUserCandidates();
  const mikrotikClient = new MikroTikClient(config.mikrotik);

  const [routerUsers, activeSessions, cookies] = await Promise.all([
    mikrotikClient.listHotspotUsers(),
    mikrotikClient.listHotspotActiveSessions(),
    mikrotikClient.listHotspotCookies()
  ]);

  const beforeRouterStateCounts: PreliveRouterStateCounts = {
    hotspotUsers: routerUsers.length,
    activeSessions: activeSessions.length,
    cookies: cookies.length
  };

  const summary = await resetPreliveGuestPortalData({
    mode,
    candidates,
    beforeCounts,
    beforeRouterStateCounts,
    routerUserIds: routerUsers.map((user) => user.id),
    activeSessionIds: activeSessions.map((session) => session.id),
    cookieIds: cookies.map((cookie) => cookie.id),
    standardRouterUserIds,
    deleteRouterUser: mikrotikClient.deleteHotspotUser.bind(mikrotikClient),
    deleteRouterUserById:
      mikrotikClient.deleteHotspotUserById.bind(mikrotikClient),
    deleteActiveSession:
      mikrotikClient.deleteHotspotActiveSession.bind(mikrotikClient),
    deleteCookie: mikrotikClient.deleteHotspotCookie.bind(mikrotikClient),
    listActiveSessionIds: async () =>
      (await mikrotikClient.listHotspotActiveSessions()).map(
        (session) => session.id
      ),
    listCookieIds: async () =>
      (await mikrotikClient.listHotspotCookies()).map((cookie) => cookie.id),
    truncateDatabase,
    loadCounts,
    loadRouterStateCounts: loadRouterStateCounts.bind(null, mikrotikClient),
    logger
  });

  if (
    summary.failedRouterUsers > 0 ||
    summary.skippedRouterUsers > 0 ||
    summary.failedActiveSessions > 0 ||
    summary.failedCookies > 0 ||
    (mode === "apply" && !summary.databaseTruncated)
  ) {
    process.exitCode = 2;
  }
}

try {
  await main();
} catch (error) {
  console.error(
    JSON.stringify({
      level: "error",
      time: new Date().toISOString(),
      event: "guest_prelive_reset_fatal_error",
      msg: "Pre-live guest portal reset failed.",
      reason: errorCategory(error)
    })
  );

  process.exitCode = 1;
} finally {
  await pool.end();
}