import assert from "node:assert/strict";
import test from "node:test";

import {
  createGuestActivationNotifier,
  type GotifyFetch
} from "../../../prod/src/lib/prod-src-lib-gotify.js";

function createNotificationInput() {
  return {
    registrationId: 10,
    deviceId: 20,
    fullName: "Test Guest",
    email: "guest@example.test",
    clientMac: "AA:BB:CC:DD:EE:FF",
    clientIp: "192.168.10.50",
    registrationMethod: "email",
    isHolidayGuest: false,
    accessDurationHours: 24,
    requestType: "initial" as const,
    activeDeviceCount: 1,
    maxDevices: 0,
    activatedAt: new Date("2030-01-01T12:00:00.000Z"),
    endsAt: new Date("2030-01-02T12:00:00.000Z")
  };
}

test(
  "blockiert Gotify-Transport im Testmodus vor fetch",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    let fetchCalls = 0;

    const fetcher: GotifyFetch = async () => {
      fetchCalls += 1;
      throw new Error("fetch darf nicht aufgerufen werden.");
    };

    try {
      process.env.APP_ENV = "test";

      await assert.rejects(
        createGuestActivationNotifier(fetcher)(
          createNotificationInput()
        ),
        new Error(
          "External Gotify transport is blocked in APP_ENV=test."
        )
      );

      assert.equal(fetchCalls, 0);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);

test(
  "verwendet keinen Gotify-Transport ohne Gotify-Konfiguration",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    let fetchCalls = 0;

    const fetcher: GotifyFetch = async () => {
      fetchCalls += 1;
      return new Response("", { status: 200 });
    };

    try {
      process.env.APP_ENV = "production";

      await createGuestActivationNotifier(fetcher)(
        createNotificationInput()
      );

      assert.equal(fetchCalls, 0);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);
