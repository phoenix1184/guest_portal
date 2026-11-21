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

test("akzeptiert einen aktuellen Hotspot-Host im Gastnetz", async () => {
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

test("lehnt einen fehlenden Hotspot-Host ab", async () => {
  await assert.rejects(
    validateQrHotspotHost({
      clientMac,
      guestNetworkCidr,
      mikrotikClient: createMikroTikClient(null)
    }),
    QrHostValidationError
  );
});

test("lehnt einen Host mit abweichender MAC ab", async () => {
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

test("lehnt eine fehlende oder ungültige Host-IP ab", async () => {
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

test("lehnt eine Host-IP außerhalb des Gastnetzes ab", async () => {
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

test("reicht einen MikroTik-Fehler unverändert weiter", async () => {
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
