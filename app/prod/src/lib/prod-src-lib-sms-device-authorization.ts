import { isIpv4InCidr, normalizedIpv4, parseIpv4Cidr } from "./prod-src-lib-guest-network.js";
import type { HotspotHostLookup } from "./prod-src-lib-qr-host-validation.js";
import { t } from "./prod-src-lib-i18n.js";

export type SmsDeviceAuthorization = (input: {
  clientMac: string;
  clientIp: string | null;
}) => Promise<void>;

export class SmsDeviceAuthorizationError extends Error {
  constructor(public readonly reason: "device_not_authorized" | "device_check_unavailable") {
    super(reason === "device_not_authorized"
      ? t("msg.open_guest_portal_directly_in_guest")
      : t("msg.device_check_temporarily_unavailable_try_again"));
    this.name = "SmsDeviceAuthorizationError";
  }
}

export function createSmsDeviceAuthorization(options: {
  guestNetworkCidr: string;
  mikrotikClient: HotspotHostLookup;
}): SmsDeviceAuthorization {
  const guestNetwork = parseIpv4Cidr(options.guestNetworkCidr);
  return async ({ clientMac, clientIp }) => {
    // clientIp must come from Fastify request.ip, never from a body field or a raw header.
    const sourceIp = normalizedIpv4(clientIp);
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(clientMac) ||
        !sourceIp || !isIpv4InCidr(sourceIp, guestNetwork)) {
      throw new SmsDeviceAuthorizationError("device_not_authorized");
    }

    let host: Awaited<ReturnType<HotspotHostLookup["findHotspotHost"]>>;
    try {
      host = await options.mikrotikClient.findHotspotHost(clientMac);
    } catch {
      throw new SmsDeviceAuthorizationError("device_check_unavailable");
    }

    const hostIp = normalizedIpv4(host?.address);
    if (!host || host["mac-address"] !== clientMac ||
        !hostIp || hostIp !== sourceIp || !isIpv4InCidr(hostIp, guestNetwork)) {
      throw new SmsDeviceAuthorizationError("device_not_authorized");
    }
  };
}
