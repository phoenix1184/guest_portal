import assert from "node:assert/strict";
import test from "node:test";

import {
  resetPreliveGuestPortalData,
  type PreliveResetCounts,
  type PreliveResetLogger,
  type PreliveRouterStateCounts
} from "../../../prod/src/lib/prod-src-lib-prelive-reset.js";

const beforeCounts: PreliveResetCounts = {
  registrations: 2,
  registrationDevices: 3,
  emailOtps: 4,
  hotspotLogins: 2,
  qrAccessTokens: 2,
  qrPairingSessions: 2,
  adminAuditLog: 4
};

const emptyCounts: PreliveResetCounts = {
  registrations: 0,
  registrationDevices: 0,
  emailOtps: 0,
  hotspotLogins: 0,
  qrAccessTokens: 0,
  qrPairingSessions: 0,
  adminAuditLog: 0
};

const beforeRouterStateCounts: PreliveRouterStateCounts = {
  hotspotUsers: 2,
  activeSessions: 1,
  cookies: 1
};

const emptyRouterStateCounts: PreliveRouterStateCounts = {
  hotspotUsers: 0,
  activeSessions: 0,
  cookies: 0
};

type ResetInputOverrides = Partial<{
  mode: "dry-run" | "apply";
  candidates: {
    hotspotLoginId: number;
    mikrotikUserId: string | null;
    mikrotikUsername: string;
  }[];
  beforeCounts: PreliveResetCounts;
  beforeRouterStateCounts: PreliveRouterStateCounts;
  routerUserIds: string[];
  activeSessionIds: string[];
  cookieIds: string[];
  standardRouterUserIds: string[];
  deleteRouterUser: (user: {
    id: string;
    username: string;
  }) => Promise<void>;
  deleteRouterUserById: (id: string) => Promise<void>;
  deleteActiveSession: (id: string) => Promise<void>;
  deleteCookie: (id: string) => Promise<void>;
  listActiveSessionIds: () => Promise<string[]>;
  listCookieIds: () => Promise<string[]>;
  truncateDatabase: () => Promise<void>;
  loadCounts: () => Promise<PreliveResetCounts>;
  loadRouterStateCounts: () => Promise<PreliveRouterStateCounts>;
  logger: PreliveResetLogger;
}>;

function createLogger(): {
  logger: PreliveResetLogger;
  infoEvents: Record<string, unknown>[];
  warnEvents: Record<string, unknown>[];
  errorEvents: Record<string, unknown>[];
} {
  const infoEvents: Record<string, unknown>[] = [];
  const warnEvents: Record<string, unknown>[] = [];
  const errorEvents: Record<string, unknown>[] = [];

  return {
    logger: {
      info(object) {
        infoEvents.push(object);
      },
      warn(object) {
        warnEvents.push(object);
      },
      error(object) {
        errorEvents.push(object);
      }
    },
    infoEvents,
    warnEvents,
    errorEvents
  };
}

function createResetInput(overrides: ResetInputOverrides = {}) {
  const { logger } = createLogger();

  return {
    mode: "dry-run" as const,
    candidates: [],
    beforeCounts,
    beforeRouterStateCounts: emptyRouterStateCounts,
    routerUserIds: [],
    activeSessionIds: [],
    cookieIds: [],
    standardRouterUserIds: [],
    deleteRouterUser: async () => {},
    deleteRouterUserById: async () => {},
    deleteActiveSession: async () => {},
    deleteCookie: async () => {},
    listActiveSessionIds: async () => [],
    listCookieIds: async () => [],
    truncateDatabase: async () => {},
    loadCounts: async () => emptyCounts,
    loadRouterStateCounts: async () => emptyRouterStateCounts,
    logger,
    ...overrides
  };
}

test(
  "meldet alle Pre-Live-Reset-Zustände im Dry-Run ohne Änderungen",
  async () => {
    const { logger, infoEvents, warnEvents, errorEvents } = createLogger();

    let deleteCalls = 0;
    let truncateCalls = 0;

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "dry-run",
        candidates: [
          {
            hotspotLoginId: 10,
            mikrotikUserId: "*A1B2",
            mikrotikUsername: "guest-10-20-a1b2c3d4"
          }
        ],
        beforeRouterStateCounts,
        routerUserIds: ["*A1B2", "*0"],
        activeSessionIds: ["*C1"],
        cookieIds: ["*D1"],
        standardRouterUserIds: ["*0"],
        deleteRouterUser: async () => {
          deleteCalls += 1;
        },
        deleteRouterUserById: async () => {
          deleteCalls += 1;
        },
        deleteActiveSession: async () => {
          deleteCalls += 1;
        },
        deleteCookie: async () => {
          deleteCalls += 1;
        },
        truncateDatabase: async () => {
          truncateCalls += 1;
        },
        logger
      })
    );

    assert.deepEqual(result, {
      mode: "dry-run",
      candidateCount: 1,
      routerUserCount: 2,
      activeSessionCount: 1,
      cookieCount: 1,
      deletedRouterUsers: 0,
      deletedActiveSessions: 0,
      deletedCookies: 0,
      retainedStandardRouterUsers: 1,
      skippedRouterUsers: 0,
      failedRouterUsers: 0,
      failedActiveSessions: 0,
      failedCookies: 0,
      databaseTruncated: false
    });

    assert.equal(deleteCalls, 0);
    assert.equal(truncateCalls, 0);
    assert.deepEqual(warnEvents, []);
    assert.deepEqual(errorEvents, []);
    assert.equal(infoEvents[0]?.event, "guest_prelive_reset_started");
    assert.equal(
      infoEvents[1]?.event,
      "guest_prelive_reset_active_session_reported"
    );
    assert.equal(
      infoEvents[2]?.event,
      "guest_prelive_reset_cookie_reported"
    );
    assert.equal(
      infoEvents[3]?.event,
      "guest_prelive_reset_router_user_reported"
    );
    assert.equal(
      infoEvents[4]?.event,
      "guest_prelive_reset_standard_router_user_retained"
    );
    assert.equal(infoEvents[5]?.event, "guest_prelive_reset_summary");
  }
);

test(
  "behält Standarduser und leert nach erfolgreicher RouterOS-Bereinigung die DB",
  async () => {
    const { logger, infoEvents, warnEvents, errorEvents } = createLogger();

    const calls: string[] = [];

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        candidates: [
          {
            hotspotLoginId: 10,
            mikrotikUserId: "*A1B2",
            mikrotikUsername: "guest-10-20-a1b2c3d4"
          }
        ],
        beforeRouterStateCounts,
        routerUserIds: ["*A1B2", "*0"],
        activeSessionIds: ["*C1"],
        cookieIds: ["*D1"],
        standardRouterUserIds: ["*0"],
        deleteActiveSession: async (id) => {
          calls.push(`active:${id}`);
        },
        deleteCookie: async (id) => {
          calls.push(`cookie:${id}`);
        },
        deleteRouterUser: async (user) => {
          calls.push(`user:${user.id}:${user.username}`);
        },
        deleteRouterUserById: async (id) => {
          calls.push(`unreferenced-user:${id}`);
        },
        truncateDatabase: async () => {
          calls.push("truncate");
        },
        loadCounts: async () => {
          calls.push("counts");
          return emptyCounts;
        },
        loadRouterStateCounts: async () => {
          calls.push("router-state-counts");

          return {
            hotspotUsers: 1,
            activeSessions: 0,
            cookies: 0
          };
        },
        logger
      })
    );

    assert.deepEqual(result, {
      mode: "apply",
      candidateCount: 1,
      routerUserCount: 2,
      activeSessionCount: 1,
      cookieCount: 1,
      deletedRouterUsers: 1,
      deletedActiveSessions: 1,
      deletedCookies: 1,
      retainedStandardRouterUsers: 1,
      skippedRouterUsers: 0,
      failedRouterUsers: 0,
      failedActiveSessions: 0,
      failedCookies: 0,
      databaseTruncated: true
    });

    assert.deepEqual(calls, [
      "active:*C1",
      "cookie:*D1",
      "user:*A1B2:guest-10-20-a1b2c3d4",
      "router-state-counts",
      "truncate",
      "counts"
    ]);
    assert.deepEqual(warnEvents, []);
    assert.deepEqual(errorEvents, []);
    assert.equal(
      infoEvents[4]?.event,
      "guest_prelive_reset_standard_router_user_retained"
    );
    assert.equal(
      infoEvents[5]?.event,
      "guest_prelive_reset_database_truncated"
    );
  }
);

test(
  "behandelt einen nach Session-Löschung bereits verschwundenen Cookie als bereinigt",
  async () => {
    const { logger, infoEvents, warnEvents, errorEvents } = createLogger();

    const cookieDeleteError = new Error(
      "MikroTik API error: 400 no such item"
    );

    let truncateCalls = 0;

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        beforeRouterStateCounts: {
          hotspotUsers: 1,
          activeSessions: 0,
          cookies: 1
        },
        cookieIds: ["*D1"],
        deleteCookie: async () => {
          throw cookieDeleteError;
        },
        listCookieIds: async () => [],
        loadRouterStateCounts: async () => ({
          hotspotUsers: 1,
          activeSessions: 0,
          cookies: 0
        }),
        truncateDatabase: async () => {
          truncateCalls += 1;
        },
        logger
      })
    );

    assert.equal(result.deletedCookies, 0);
    assert.equal(result.failedCookies, 0);
    assert.equal(result.databaseTruncated, true);
    assert.equal(truncateCalls, 1);
    assert.deepEqual(warnEvents, []);
    assert.deepEqual(errorEvents, []);
    assert.equal(
      infoEvents[1]?.event,
      "guest_prelive_reset_cookie_already_absent"
    );
    assert.deepEqual(infoEvents[1]?.err, {
      reason: "unexpected_failure"
    });
    assert.equal(JSON.stringify(infoEvents).includes(cookieDeleteError.message), false);
  }
);

test(
  "wertet Cookie-Löschfehler als Fehler, wenn der Cookie weiter vorhanden ist",
  async () => {
    const { logger, errorEvents } = createLogger();

    const cookieDeleteError = new Error("MikroTik API error: 500 failure");

    let truncateCalls = 0;

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        beforeRouterStateCounts: {
          hotspotUsers: 1,
          activeSessions: 0,
          cookies: 1
        },
        cookieIds: ["*D1"],
        deleteCookie: async () => {
          throw cookieDeleteError;
        },
        listCookieIds: async () => ["*D1"],
        truncateDatabase: async () => {
          truncateCalls += 1;
        },
        logger
      })
    );

    assert.equal(result.failedCookies, 1);
    assert.equal(result.databaseTruncated, false);
    assert.equal(truncateCalls, 0);
    assert.equal(
      errorEvents[0]?.event,
      "guest_prelive_reset_cookie_delete_failed"
    );
    assert.deepEqual(errorEvents[0]?.err, {
      reason: "unexpected_failure"
    });
    assert.equal(JSON.stringify(errorEvents).includes(cookieDeleteError.message), false);
    assert.equal(
      errorEvents[1]?.event,
      "guest_prelive_reset_database_truncate_blocked"
    );
  }
);

test(
  "behandelt bereits entfernten referenzierten RouterOS-User als bereinigt",
  async () => {
    const { logger, infoEvents, warnEvents, errorEvents } = createLogger();

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        candidates: [
          {
            hotspotLoginId: 10,
            mikrotikUserId: "*A1B2",
            mikrotikUsername: "guest-10-20-a1b2c3d4"
          }
        ],
        routerUserIds: ["*0"],
        standardRouterUserIds: ["*0"],
        loadRouterStateCounts: async () => ({
          hotspotUsers: 1,
          activeSessions: 0,
          cookies: 0
        }),
        logger
      })
    );

    assert.equal(result.databaseTruncated, true);
    assert.equal(result.deletedRouterUsers, 0);
    assert.equal(result.retainedStandardRouterUsers, 1);
    assert.deepEqual(warnEvents, []);
    assert.deepEqual(errorEvents, []);
    assert.equal(
      infoEvents[1]?.event,
      "guest_prelive_reset_router_user_already_absent"
    );
  }
);

test(
  "blockiert DB-Reset bei fehlender MikroTik-Referenz",
  async () => {
    const { logger, warnEvents, errorEvents } = createLogger();

    let truncateCalls = 0;

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        candidates: [
          {
            hotspotLoginId: 10,
            mikrotikUserId: null,
            mikrotikUsername: "guest-10-20-a1b2c3d4"
          }
        ],
        truncateDatabase: async () => {
          truncateCalls += 1;
        },
        logger
      })
    );

    assert.equal(result.databaseTruncated, false);
    assert.equal(result.skippedRouterUsers, 1);
    assert.equal(truncateCalls, 0);
    assert.equal(warnEvents.length, 1);
    assert.equal(
      errorEvents[0]?.event,
      "guest_prelive_reset_database_truncate_blocked"
    );
  }
);

test(
  "blockiert DB-Reset bei fehlgeschlagener RouterOS-Löschung",
  async () => {
    const { logger, errorEvents } = createLogger();

    const routerError = new Error("RouterOS unavailable");

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        candidates: [
          {
            hotspotLoginId: 10,
            mikrotikUserId: "*A1B2",
            mikrotikUsername: "guest-10-20-a1b2c3d4"
          }
        ],
        routerUserIds: ["*A1B2"],
        deleteRouterUser: async () => {
          throw routerError;
        },
        logger
      })
    );

    assert.equal(result.databaseTruncated, false);
    assert.equal(result.failedRouterUsers, 1);
    assert.equal(
      errorEvents[0]?.event,
      "guest_prelive_reset_router_user_delete_failed"
    );
    assert.deepEqual(errorEvents[0]?.err, {
      reason: "unexpected_failure"
    });
    assert.equal(JSON.stringify(errorEvents).includes(routerError.message), false);
    assert.equal(
      errorEvents[1]?.event,
      "guest_prelive_reset_database_truncate_blocked"
    );
  }
);

test(
  "blockiert DB-Reset wenn aktive Sessions oder Cookies verbleiben",
  async () => {
    const { logger, errorEvents } = createLogger();

    let truncateCalls = 0;

    const result = await resetPreliveGuestPortalData(
      createResetInput({
        mode: "apply",
        loadRouterStateCounts: async () => ({
          hotspotUsers: 1,
          activeSessions: 1,
          cookies: 0
        }),
        truncateDatabase: async () => {
          truncateCalls += 1;
        },
        logger
      })
    );

    assert.equal(result.databaseTruncated, false);
    assert.equal(truncateCalls, 0);
    assert.equal(
      errorEvents[0]?.event,
      "guest_prelive_reset_database_truncate_blocked"
    );
    assert.equal(
      errorEvents[0]?.reason,
      "routeros_dynamic_state_remaining_after_cleanup"
    );
  }
);