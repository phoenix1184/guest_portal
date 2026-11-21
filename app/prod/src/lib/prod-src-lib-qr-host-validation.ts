import {
  isIpv4InCidr,
  isValidIpv4,
  parseIpv4Cidr
} from "./prod-src-lib-guest-network.js";
import { t } from "./prod-src-lib-i18n.js";

export type HotspotHostLookup = {
  findHotspotHost(macAddress: string): Promise<{
    address?: string;
    "mac-address"?: string;
  } | null>;
};

export class QrHostValidationError extends Error {
  constructor() {
    super(t("msg.device_cannot_confirmed_qr_access_at"));
    this.name = "QrHostValidationError";
  }
}

export async function validateQrHotspotHost(input: {
  clientMac: string;
  guestNetworkCidr: string;
  mikrotikClient: HotspotHostLookup;
}): Promise<{ clientIp: string }> {
  const guestNetwork = parseIpv4Cidr(input.guestNetworkCidr);
  const host = await input.mikrotikClient.findHotspotHost(input.clientMac);

  if (
    !host ||
    host["mac-address"] !== input.clientMac ||
    typeof host.address !== "string" ||
    !isValidIpv4(host.address) ||
    !isIpv4InCidr(host.address, guestNetwork)
  ) {
    throw new QrHostValidationError();
  }

  return { clientIp: host.address };
}
