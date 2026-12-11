import assert from "node:assert/strict";
import test from "node:test";

import {
  runWithMikrotikUserCompensation,
  type ActivationCompensationLogger,
  type RouterUserReference
} from "../../../prod/src/lib/prod-src-lib-hotspot-activation-compensation.js";

const routerUser: RouterUserReference = {
  id: "*A1B2",
  username: "guest-1-2-a1b2c3d4"
};

function createLogger(): {
  logger: ActivationCompensationLogger;
  infoEvents: Record<string, unknown>[];
  errorEvents: Record<string, unknown>[];
} {
  const infoEvents: Record<string, unknown>[] = [];
  const errorEvents: Record<string, unknown>[] = [];

  return {
    logger: {
      info(object) {
        infoEvents.push(object);
      },
      error(object) {
        errorEvents.push(object);
      }
    },
    infoEvents,
    errorEvents
  };
}

test("returns the persistence result and deletes no user", async () => {
  let deleteCalled = false;

  const result = await runWithMikrotikUserCompensation({
    context: {
      registrationId: 10,
      deviceId: 20
    },
    createRouterUser: async () => routerUser,
    persistAccess: async () => ({
      hotspotLoginId: 30
    }),
    deleteRouterUser: async () => {
      deleteCalled = true;
    }
  });

  assert.deepEqual(result, {
    hotspotLoginId: 30
  });
  assert.equal(deleteCalled, false);
});

test("does not call persistence when creation fails", async () => {
  let persistCalled = false;

  await assert.rejects(
    runWithMikrotikUserCompensation({
      context: {
        registrationId: 10,
        deviceId: 20
      },
      createRouterUser: async () => {
        throw new Error("MikroTik create failed");
      },
      persistAccess: async () => {
        persistCalled = true;
      },
      deleteRouterUser: async () => undefined
    }),
    new Error("MikroTik create failed")
  );

  assert.equal(persistCalled, false);
});

test("rejects a missing MikroTik ID before persistence", async () => {
  let persistCalled = false;

  await assert.rejects(
    runWithMikrotikUserCompensation({
      context: {
        registrationId: 10,
        deviceId: 20
      },
      createRouterUser: async () => ({
        id: "   ",
        username: routerUser.username
      }),
      persistAccess: async () => {
        persistCalled = true;
      },
      deleteRouterUser: async () => undefined
    }),
    new Error(
      "MikroTik returned no valid ID for the newly created hotspot user."
    )
  );

  assert.equal(persistCalled, false);
});

test("rejects a missing MikroTik username before persistence", async () => {
  let persistCalled = false;

  await assert.rejects(
    runWithMikrotikUserCompensation({
      context: {
        registrationId: 10,
        deviceId: 20
      },
      createRouterUser: async () => ({
        id: routerUser.id,
        username: "   "
      }),
      persistAccess: async () => {
        persistCalled = true;
      },
      deleteRouterUser: async () => undefined
    }),
    new Error(
      "MikroTik returned no valid name for the newly created hotspot user."
    )
  );

  assert.equal(persistCalled, false);
});

test("deletes the newly created user on a persistence error", async () => {
  const deletedUsers: RouterUserReference[] = [];
  const { logger, infoEvents, errorEvents } = createLogger();
  const persistError = new Error("Database insert failed");

  await assert.rejects(
    runWithMikrotikUserCompensation({
      context: {
        registrationId: 10,
        deviceId: 20
      },
      createRouterUser: async () => routerUser,
      persistAccess: async () => {
        throw persistError;
      },
      deleteRouterUser: async (user) => {
        deletedUsers.push(user);
      },
      logger
    }),
    persistError
  );

  assert.deepEqual(deletedUsers, [routerUser]);
  assert.deepEqual(infoEvents, [
    {
      event: "guest_mikrotik_user_rollback_succeeded",
      registrationId: 10,
      deviceId: 20,
      mikrotikUserId: routerUser.id,
      mikrotikUsername: routerUser.username
    }
  ]);
  assert.deepEqual(errorEvents, []);
});

test("keeps the persistence error when the rollback fails too", async () => {
  const { logger, infoEvents, errorEvents } = createLogger();
  const persistError = new Error("Database insert failed");
  const rollbackError = new Error("MikroTik delete failed");

  await assert.rejects(
    runWithMikrotikUserCompensation({
      context: {
        registrationId: 10,
        deviceId: 20
      },
      createRouterUser: async () => routerUser,
      persistAccess: async () => {
        throw persistError;
      },
      deleteRouterUser: async () => {
        throw rollbackError;
      },
      logger
    }),
    persistError
  );

  assert.deepEqual(infoEvents, []);
  assert.equal(errorEvents.length, 1);

  assert.equal(
    errorEvents[0]?.event,
    "guest_mikrotik_user_rollback_failed"
  );
  assert.equal(
    errorEvents[0]?.registrationId,
    10
  );
  assert.equal(
    errorEvents[0]?.deviceId,
    20
  );
  assert.equal(
    errorEvents[0]?.mikrotikUserId,
    routerUser.id
  );
  assert.equal(
    errorEvents[0]?.mikrotikUsername,
    routerUser.username
  );
  assert.equal(
    errorEvents[0]?.err,
    rollbackError
  );
});