import { isIP } from "node:net";

export type ParsedIpv4Cidr = {
  address: string;
  prefixLength: number;
  network: number;
  mask: number;
};

function parseIpv4(value: string): number | null {
  const parts = value.split(".");

  if (parts.length !== 4) {
    return null;
  }

  let result = 0;

  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }

    const valueAsNumber = Number(part);

    if (
      !Number.isSafeInteger(valueAsNumber) ||
      valueAsNumber < 0 ||
      valueAsNumber > 255
    ) {
      return null;
    }

    result = (result << 8) | valueAsNumber;
  }

  return result >>> 0;
}

export function isValidIpv4(value?: string): boolean {
  return Boolean(value && parseIpv4(value.trim()) !== null);
}

export function parseIpv4Cidr(value: string): ParsedIpv4Cidr {
  const [rawAddress, rawPrefix, ...rest] = value.trim().split("/");

  if (
    !rawAddress ||
    !rawPrefix ||
    rest.length > 0 ||
    !/^\d{1,2}$/.test(rawPrefix)
  ) {
    throw new Error("Guest network CIDR must be a valid IPv4 CIDR.");
  }

  const addressAsNumber = parseIpv4(rawAddress);

  if (addressAsNumber === null) {
    throw new Error("Guest network CIDR must contain a valid IPv4 address.");
  }

  const prefixLength = Number(rawPrefix);

  if (
    !Number.isSafeInteger(prefixLength) ||
    prefixLength < 0 ||
    prefixLength > 32
  ) {
    throw new Error(
      "Guest network CIDR prefix length must be between 0 and 32."
    );
  }

  const mask = prefixLength === 0
    ? 0
    : (0xffffffff << (32 - prefixLength)) >>> 0;

  return {
    address: rawAddress,
    prefixLength,
    network: addressAsNumber & mask,
    mask
  };
}

export function isIpv4InCidr(
  value: string,
  cidr: ParsedIpv4Cidr
): boolean {
  const addressAsNumber = parseIpv4(value.trim());

  if (addressAsNumber === null) {
    return false;
  }

  return (addressAsNumber & cidr.mask) === cidr.network;
}

export function normalizedIpv4(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim().replace(/^::ffff:/i, "");
  return isIP(address) === 4 ? address : null;
}
