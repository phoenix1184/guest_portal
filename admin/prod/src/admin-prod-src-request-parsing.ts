import { t } from "./admin-prod-src-i18n.js";
import type { QrAccessType, QrTokenStatus, RegistrationMethod } from "./admin-prod-src-qr-service.js";

const tokenStatuses: QrTokenStatus[] = [
  "available",
  "reserved",
  "consumed",
  "failed",
  "expired",
  "revoked",
  "replaced",
  "pending",
  "verified",
  "active",
  "cancelled"
];

const registrationMethods: RegistrationMethod[] = ["email", "qr", "sms"];
const maxHostGuestNameLength = 80;

export function parseAccessType(value: string | undefined): QrAccessType | null {
  if (value === "day" || value === "holiday") {
    return value;
  }
  return null;
}

export function parseTokenStatus(value: string | undefined): QrTokenStatus | null {
  if (!value) {
    return null;
  }
  return tokenStatuses.includes(value as QrTokenStatus)
    ? (value as QrTokenStatus)
    : null;
}

export function parseRegistrationMethod(
  value: string | undefined
): RegistrationMethod | null {
  if (!value) {
    return null;
  }
  return registrationMethods.includes(value as RegistrationMethod)
    ? (value as RegistrationMethod)
    : null;
}

export function parsePositiveInteger(value: string | undefined): number | null {
  if (!value || !/^[1-9][0-9]*$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseOptionalHostGuestName(
  value: unknown
): { value: string | null } | { error: string } {
  if (value === undefined || value === null) {
    return { value: null };
  }

  if (typeof value !== "string") {
    return { error: t("msg.guest_name_must_text") };
  }

  const normalized = value.trim();

  if (!normalized) {
    return { value: null };
  }

  if (normalized.length > maxHostGuestNameLength) {
    return {
      error: t("msg.guest_name_may_contain_at_most", { maxHostGuestNameLength })
    };
  }

  return { value: normalized };
}
