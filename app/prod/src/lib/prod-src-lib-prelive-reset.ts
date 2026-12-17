import { errorCategory } from "./prod-src-lib-http-errors.js";

export type PreliveResetMode = "dry-run" | "apply";

export type PreliveResetCandidate = {
  hotspotLoginId: number;
  mikrotikUserId: string | null;
  mikrotikUsername: string;
};

export type PreliveResetCounts = {
  registrations: number;
  registrationDevices: number;
  emailOtps: number;
  hotspotLogins: number;
  qrAccessTokens: number;
  qrPairingSessions: number;
  adminAuditLog: number;
};

export type PreliveRouterStateCounts = {
  hotspotUsers: number;
  activeSessions: number;
  cookies: number;
};

export type PreliveResetLogger = {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
};

export type PreliveResetSummary = {
  mode: PreliveResetMode;
  candidateCount: number;
  routerUserCount: number;
  activeSessionCount: number;
  cookieCount: number;
  deletedRouterUsers: number;
  deletedActiveSessions: number;
  deletedCookies: number;
  retainedStandardRouterUsers: number;
  skippedRouterUsers: number;
  failedRouterUsers: number;
  failedActiveSessions: number;
  failedCookies: number;
  databaseTruncated: boolean;
};

type DeleteRouterStateInput = {
  ids: string[];
  mode: PreliveResetMode;
  eventPrefix: string;
  resourceName: string;
  deleteOne(id: string): Promise<void>;
  listRemainingIds(): Promise<string[]>;
  logger: PreliveResetLogger;
  onDeleted(): void;
  onFailed(): void;
};

function createSummary(input: {
  mode: PreliveResetMode;
  candidateCount: number;
  routerUserCount: number;
  activeSessionCount: number;
  cookieCount: number;
}): PreliveResetSummary {
  return {
    mode: input.mode,
    candidateCount: input.candidateCount,
    routerUserCount: input.routerUserCount,
    activeSessionCount: input.activeSessionCount,
    cookieCount: input.cookieCount,
    deletedRouterUsers: 0,
    deletedActiveSessions: 0,
    deletedCookies: 0,
    retainedStandardRouterUsers: 0,
    skippedRouterUsers: 0,
    failedRouterUsers: 0,
    failedActiveSessions: 0,
    failedCookies: 0,
    databaseTruncated: false
  };
}

function hasRouterUserReference(
  candidate: PreliveResetCandidate
): candidate is PreliveResetCandidate & {
  mikrotikUserId: string;
} {
  return (
    typeof candidate.mikrotikUserId === "string" &&
    candidate.mikrotikUserId.trim().length > 0 &&
    candidate.mikrotikUsername.trim().length > 0
  );
}

function serializeError(error: unknown): Record<string, unknown> {
  return { reason: errorCategory(error) };
}

async function deleteRouterState(
  input: DeleteRouterStateInput
): Promise<void> {
  for (const id of input.ids) {
    if (input.mode === "dry-run") {
      input.logger.info(
        {
          event: `${input.eventPrefix}_reported`,
          id
        },
        `Pre-live reset ${input.resourceName} reported`
      );
      continue;
    }

    try {
      await input.deleteOne(id);
      input.onDeleted();

      input.logger.info(
        {
          event: `${input.eventPrefix}_deleted`,
          id
        },
        `Pre-live reset ${input.resourceName} deleted`
      );
    } catch (error) {
      try {
        const remainingIds = new Set(await input.listRemainingIds());

        if (!remainingIds.has(id)) {
          input.logger.info(
            {
              event: `${input.eventPrefix}_already_absent`,
              id,
              err: serializeError(error)
            },
            `Pre-live reset ${input.resourceName} was already absent`
          );
          continue;
        }
      } catch (verificationError) {
        input.logger.error(
          {
            event: `${input.eventPrefix}_verification_failed`,
            id,
            err: serializeError(error),
            verificationErr: serializeError(verificationError)
          },
          `Pre-live reset ${input.resourceName} deletion could not be verified`
        );
      }

      input.onFailed();

      input.logger.error(
        {
          event: `${input.eventPrefix}_delete_failed`,
          id,
          err: serializeError(error)
        },
        `Pre-live reset ${input.resourceName} deletion failed`
      );
    }
  }
}

export async function resetPreliveGuestPortalData(input: {
  mode: PreliveResetMode;
  candidates: PreliveResetCandidate[];
  beforeCounts: PreliveResetCounts;
  beforeRouterStateCounts: PreliveRouterStateCounts;
  routerUserIds: string[];
  activeSessionIds: string[];
  cookieIds: string[];
  standardRouterUserIds: string[];
  deleteRouterUser(user: {
    id: string;
    username: string;
  }): Promise<void>;
  deleteRouterUserById(id: string): Promise<void>;
  deleteActiveSession(id: string): Promise<void>;
  deleteCookie(id: string): Promise<void>;
  listActiveSessionIds(): Promise<string[]>;
  listCookieIds(): Promise<string[]>;
  truncateDatabase(): Promise<void>;
  loadCounts(): Promise<PreliveResetCounts>;
  loadRouterStateCounts(): Promise<PreliveRouterStateCounts>;
  logger: PreliveResetLogger;
}): Promise<PreliveResetSummary> {
  const summary = createSummary({
    mode: input.mode,
    candidateCount: input.candidates.length,
    routerUserCount: input.routerUserIds.length,
    activeSessionCount: input.activeSessionIds.length,
    cookieCount: input.cookieIds.length
  });

  const existingRouterUserIds = new Set(input.routerUserIds);
  const standardRouterUserIds = new Set(input.standardRouterUserIds);

  input.logger.info(
    {
      event: "guest_prelive_reset_started",
      mode: input.mode,
      candidateCount: input.candidates.length,
      beforeCounts: input.beforeCounts,
      beforeRouterStateCounts: input.beforeRouterStateCounts,
      standardRouterUserIds: input.standardRouterUserIds
    },
    "Pre-live guest portal reset started"
  );

  await deleteRouterState({
    ids: input.activeSessionIds,
    mode: input.mode,
    eventPrefix: "guest_prelive_reset_active_session",
    resourceName: "active Hotspot session",
    deleteOne: input.deleteActiveSession,
    listRemainingIds: input.listActiveSessionIds,
    logger: input.logger,
    onDeleted: () => {
      summary.deletedActiveSessions += 1;
    },
    onFailed: () => {
      summary.failedActiveSessions += 1;
    }
  });

  await deleteRouterState({
    ids: input.cookieIds,
    mode: input.mode,
    eventPrefix: "guest_prelive_reset_cookie",
    resourceName: "Hotspot cookie",
    deleteOne: input.deleteCookie,
    listRemainingIds: input.listCookieIds,
    logger: input.logger,
    onDeleted: () => {
      summary.deletedCookies += 1;
    },
    onFailed: () => {
      summary.failedCookies += 1;
    }
  });

  const handledRouterUserIds = new Set<string>();

  for (const candidate of input.candidates) {
    const eventData = {
      hotspotLoginId: candidate.hotspotLoginId,
      mikrotikUserId: candidate.mikrotikUserId,
      mikrotikUsername: candidate.mikrotikUsername
    };

    if (!hasRouterUserReference(candidate)) {
      summary.skippedRouterUsers += 1;

      input.logger.warn(
        {
          event: "guest_prelive_reset_router_user_skipped",
          reason: "missing_mikrotik_user_reference",
          ...eventData
        },
        "Pre-live reset router user skipped"
      );
      continue;
    }

    if (handledRouterUserIds.has(candidate.mikrotikUserId)) {
      summary.skippedRouterUsers += 1;

      input.logger.warn(
        {
          event: "guest_prelive_reset_router_user_skipped",
          reason: "duplicate_mikrotik_user_reference",
          ...eventData
        },
        "Pre-live reset router user skipped"
      );
      continue;
    }

    handledRouterUserIds.add(candidate.mikrotikUserId);

    if (!existingRouterUserIds.has(candidate.mikrotikUserId)) {
      input.logger.info(
        {
          event: "guest_prelive_reset_router_user_already_absent",
          ...eventData
        },
        "Pre-live reset router user was already absent"
      );
      continue;
    }

    if (input.mode === "dry-run") {
      input.logger.info(
        {
          event: "guest_prelive_reset_router_user_reported",
          ...eventData
        },
        "Pre-live reset router user reported"
      );
      continue;
    }

    try {
      await input.deleteRouterUser({
        id: candidate.mikrotikUserId,
        username: candidate.mikrotikUsername
      });

      summary.deletedRouterUsers += 1;

      input.logger.info(
        {
          event: "guest_prelive_reset_router_user_deleted",
          ...eventData
        },
        "Pre-live reset router user deleted"
      );
    } catch (error) {
      summary.failedRouterUsers += 1;

      input.logger.error(
        {
          event: "guest_prelive_reset_router_user_delete_failed",
          ...eventData,
          err: serializeError(error)
        },
        "Pre-live reset router user deletion failed"
      );
    }
  }

  const remainingRouterUserIds = input.routerUserIds.filter(
    (id) => !handledRouterUserIds.has(id) && !standardRouterUserIds.has(id)
  );

  for (const id of input.routerUserIds) {
    if (!standardRouterUserIds.has(id)) {
      continue;
    }

    summary.retainedStandardRouterUsers += 1;

    input.logger.info(
      {
        event: "guest_prelive_reset_standard_router_user_retained",
        id
      },
      "Pre-live reset retained standard RouterOS user"
    );
  }

  await deleteRouterState({
    ids: remainingRouterUserIds,
    mode: input.mode,
    eventPrefix: "guest_prelive_reset_unreferenced_router_user",
    resourceName: "unreferenced Hotspot user",
    deleteOne: input.deleteRouterUserById,
    listRemainingIds: async () => input.routerUserIds,
    logger: input.logger,
    onDeleted: () => {
      summary.deletedRouterUsers += 1;
    },
    onFailed: () => {
      summary.failedRouterUsers += 1;
    }
  });

  if (input.mode === "dry-run") {
    input.logger.info(
      {
        event: "guest_prelive_reset_summary",
        ...summary
      },
      "Pre-live guest portal reset finished"
    );

    return summary;
  }

  if (
    summary.skippedRouterUsers > 0 ||
    summary.failedRouterUsers > 0 ||
    summary.failedActiveSessions > 0 ||
    summary.failedCookies > 0
  ) {
    input.logger.error(
      {
        event: "guest_prelive_reset_database_truncate_blocked",
        skippedRouterUsers: summary.skippedRouterUsers,
        failedRouterUsers: summary.failedRouterUsers,
        failedActiveSessions: summary.failedActiveSessions,
        failedCookies: summary.failedCookies
      },
      "Pre-live reset database truncate blocked because RouterOS cleanup was incomplete"
    );

    input.logger.info(
      {
        event: "guest_prelive_reset_summary",
        ...summary
      },
      "Pre-live guest portal reset finished"
    );

    return summary;
  }

  const afterRouterStateCounts = await input.loadRouterStateCounts();

  if (
    afterRouterStateCounts.activeSessions > 0 ||
    afterRouterStateCounts.cookies > 0
  ) {
    input.logger.error(
      {
        event: "guest_prelive_reset_database_truncate_blocked",
        reason: "routeros_dynamic_state_remaining_after_cleanup",
        afterRouterStateCounts
      },
      "Pre-live reset database truncate blocked because RouterOS dynamic state remains"
    );

    input.logger.info(
      {
        event: "guest_prelive_reset_summary",
        ...summary,
        afterRouterStateCounts
      },
      "Pre-live guest portal reset finished"
    );

    return summary;
  }

  await input.truncateDatabase();
  summary.databaseTruncated = true;

  const afterCounts = await input.loadCounts();

  input.logger.info(
    {
      event: "guest_prelive_reset_database_truncated",
      afterCounts,
      afterRouterStateCounts
    },
    "Pre-live reset database tables truncated"
  );

  input.logger.info(
    {
      event: "guest_prelive_reset_summary",
      ...summary,
      afterCounts,
      afterRouterStateCounts
    },
    "Pre-live guest portal reset finished"
  );

  return summary;
}