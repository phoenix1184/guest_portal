export type RouterUserReference = {
  id: string;
  username: string;
};

export type ActivationCompensationContext = {
  registrationId: number;
  deviceId: number;
};

export type ActivationCompensationLogger = {
  info: (
    object: Record<string, unknown>,
    message: string
  ) => void;
  error: (
    object: Record<string, unknown>,
    message: string
  ) => void;
};

export async function runWithMikrotikUserCompensation<T>(input: {
  context: ActivationCompensationContext;
  createRouterUser: () => Promise<RouterUserReference>;
  persistAccess: (
    routerUser: RouterUserReference
  ) => Promise<T>;
  deleteRouterUser: (
    routerUser: RouterUserReference
  ) => Promise<void>;
  logger?: ActivationCompensationLogger;
}): Promise<T> {
  const routerUser = await input.createRouterUser();

  if (!routerUser.id.trim()) {
    throw new Error(
      "MikroTik returned no valid ID for the newly created hotspot user."
    );
  }

  if (!routerUser.username.trim()) {
    throw new Error(
      "MikroTik returned no valid name for the newly created hotspot user."
    );
  }

  try {
    return await input.persistAccess(routerUser);
  } catch (persistError) {
    try {
      await input.deleteRouterUser(routerUser);

      input.logger?.info(
        {
          event: "guest_mikrotik_user_rollback_succeeded",
          registrationId: input.context.registrationId,
          deviceId: input.context.deviceId,
          mikrotikUserId: routerUser.id,
          mikrotikUsername: routerUser.username
        },
        "Guest MikroTik user rollback succeeded"
      );
    } catch (rollbackError) {
      input.logger?.error(
        {
          event: "guest_mikrotik_user_rollback_failed",
          registrationId: input.context.registrationId,
          deviceId: input.context.deviceId,
          mikrotikUserId: routerUser.id,
          mikrotikUsername: routerUser.username,
          err: rollbackError
        },
        "Guest MikroTik user rollback failed"
      );
    }

    throw persistError;
  }
}