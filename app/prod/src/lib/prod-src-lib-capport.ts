import { isIpv4InCidr, normalizedIpv4, parseIpv4Cidr } from "./prod-src-lib-guest-network.js";

export type CapportHost = { address?: string; "mac-address"?: string } | null;

export type CapportDeps = {
  guestNetworkCidr: string;
  publicBaseUrl: string;
  findHostByAddress(address: string): Promise<CapportHost>;
  isDeviceActive(mac: string): Promise<boolean>;
};

export type CapportBody = { captive: boolean; "user-portal-url"?: string };

const macPattern = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

function portalUrl(publicBaseUrl: string, mac: string | null): string {
  const url = new URL("/", publicBaseUrl);
  if (mac) url.searchParams.set("mac", mac);
  return url.toString();
}

/**
 * RFC 8908 captive-portal status for the requesting client.
 * Fails towards "captive" so that the existing hotspot redirect flow stays the fallback:
 * unknown IP, router error, no unique host or foreign network all answer captive=true
 * with the plain portal URL. The MAC is only ever placed into the URL for the client's own IP.
 */
export async function resolveCaptiveStatus(deps: CapportDeps, clientIp: string | null): Promise<CapportBody> {
  const fallback: CapportBody = { captive: true, "user-portal-url": portalUrl(deps.publicBaseUrl, null) };
  const sourceIp = normalizedIpv4(clientIp);
  if (!sourceIp || !isIpv4InCidr(sourceIp, parseIpv4Cidr(deps.guestNetworkCidr))) return fallback;

  let mac: string | null = null;
  try {
    const host = await deps.findHostByAddress(sourceIp);
    const hostIp = normalizedIpv4(host?.address);
    const hostMac = typeof host?.["mac-address"] === "string" ? host["mac-address"].trim().toUpperCase() : "";
    if (hostIp === sourceIp && macPattern.test(hostMac)) mac = hostMac;
  } catch {
    return fallback;
  }
  if (!mac) return fallback;

  try {
    if (await deps.isDeviceActive(mac)) return { captive: false };
  } catch {
    return fallback;
  }
  return { captive: true, "user-portal-url": portalUrl(deps.publicBaseUrl, mac) };
}
