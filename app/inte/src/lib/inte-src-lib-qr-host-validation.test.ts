import assert from "node:assert/strict";
import test from "node:test";

import {
  QrHostValidationError,
  validateQrHotspotHost
} from "../../../prod/src/lib/prod-src-lib-qr-host-validation.js";

const clientMac = "AA:BB:CC:DD:EE:FF";
const guestNetworkCidr = "192.168.10.0/24";

function createMikroTikClient(
  result:
    | { address?: string; "mac-address"?: string }
    | null
    | Error
) {
  return {
    async findHotspotHost(macAddress: string) {
      assert.equal(macAddress, clientMac);

      if (result instanceof Error) {
        throw result;
      }

      return result;
    }
  };
}

test("accepts a current hotspot host in the guest network", async () => {
  const result = await validateQrHotspotHost({
    clientMac,
    guestNetworkCidr,
    mikrotikClient: createMikroTikClient({
      address: "192.168.10.50",
      "mac-address": clientMac
    })
  });

  assert.deepEqual(result, { clientIp: "192.168.10.50" });
});

test("rejects a missing hotspot host", async () => {
  await assert.rejects(
    validateQrHotspotHost({
      clientMac,
      guestNetworkCidr,
      mikrotikClient: createMikroTikClient(null)
    }),
    QrHostValidationError
  );
});

test("rejects a host with a different MAC", async () => {
  await assert.rejects(
    validateQrHotspotHost({
      clientMac,
      guestNetworkCidr,
      mikrotikClient: createMikroTikClient({
        address: "192.168.10.50",
        "mac-address": "11:22:33:44:55:66"
      })
    }),
    QrHostValidationError
  );
});

test("rejects a missing or invalid host IP", async () => {
  for (const address of [undefined, "", "not-an-ip", "192.168.10.999"]) {
    await assert.rejects(
      validateQrHotspotHost({
        clientMac,
        guestNetworkCidr,
        mikrotikClient: createMikroTikClient({
          address,
          "mac-address": clientMac
        })
      }),
      QrHostValidationError
    );
  }
});

test("rejects a host IP outside the guest network", async () => {
  await assert.rejects(
    validateQrHotspotHost({
      clientMac,
      guestNetworkCidr,
      mikrotikClient: createMikroTikClient({
        address: "192.168.11.50",
        "mac-address": clientMac
      })
    }),
    QrHostValidationError
  );
});

test("passes a MikroTik error on unchanged", async () => {
  const routerError = new Error("MikroTik nicht erreichbar");

  await assert.rejects(
    validateQrHotspotHost({
      clientMac,
      guestNetworkCidr,
      mikrotikClient: createMikroTikClient(routerError)
    }),
    routerError
  );
});
