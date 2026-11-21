import type { FastifyInstance } from "fastify";
import { config } from "../prod-src-config.js";
import { findActiveDeviceByMac, getClientIp } from "../lib/prod-src-lib-guest-access.js";
import { MikroTikClient } from "../lib/prod-src-lib-mikrotik-client.js";
import { resolveCaptiveStatus } from "../lib/prod-src-lib-capport.js";

// RFC 8908 Captive Portal API, advertised via DHCP option 114 (RFC 8910).
// Purely additive: the MikroTik hotspot redirect with ?mac=... remains the fallback.
export async function capportRoutes(app: FastifyInstance) {
  const mikrotik = new MikroTikClient(config.mikrotik);
  app.get("/capport/api", async (request, reply) => {
    const body = await resolveCaptiveStatus({
      guestNetworkCidr: config.qr.guestNetworkCidr,
      publicBaseUrl: config.publicBaseUrl,
      findHostByAddress: address => mikrotik.findHotspotHostByAddress(address),
      isDeviceActive: async mac => Boolean(await findActiveDeviceByMac(mac, new Date()))
    }, getClientIp(request));
    return reply.type("application/captive+json").send(body);
  });
}
