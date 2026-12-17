import { defaultLanguage, localeFor, td } from "./prod-src-lib-i18n.js";
import { config } from "../prod-src-config.js";

/** Budget identifiers (see the budget definitions) to their translated names. */
const BUDGET_LABELS: Record<string, "msg.budget_label_email_hour" | "msg.budget_label_email_day" | "msg.budget_label_sms_hour" | "msg.budget_label_sms_day" | "msg.budget_label_qr_pair_minute"> = {
  "email-hour": "msg.budget_label_email_hour", "email-day": "msg.budget_label_email_day",
  "sms-hour": "msg.budget_label_sms_hour", "sms-day": "msg.budget_label_sms_day",
  "qr-pair-minute": "msg.budget_label_qr_pair_minute"
};

export type GotifyGuestActivation = {
  registrationId: number;
  deviceId: number;
  fullName: string | null;
  email: string | null;
  clientMac: string;
  clientIp: string | null;
  registrationMethod: string;
  isHolidayGuest: boolean;
  accessDurationHours: number;
  /** 30 days requested, not decided yet: the notification links to the approval. */
  holidayRequested?: boolean;
  requestType: "initial" | "additional";
  activeDeviceCount: number;
  maxDevices: number;
  activatedAt: Date;
  endsAt: Date;
};

export type GotifyFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export type SendGuestActivationNotification = (
  input: GotifyGuestActivation
) => Promise<void>;

const testTransportBlockedMessage =
  "External Gotify transport is blocked in APP_ENV=test.";

function isTestEnvironment(): boolean {
  return process.env.APP_ENV?.trim() === "test";
}

function formatDuration(hours: number): string {
  if (hours === 24) {
    return td("msg.24_hours");
  }

  if (hours % (24 * 30) === 0) {
    const months = hours / (24 * 30);

    return months === 1
      ? td("msg.30_days")
      : td("msg.days", { value: months * 30 });
  }

  if (hours % 24 === 0) {
    const days = hours / 24;

    return days === 1
      ? td("msg.gotify_one_day")
      : td("msg.days_2", { days });
  }

  return td("msg.hours", { hours });
}

function formatRegistrationMethod(method: string): string {
  const labels: Record<string, string> = {
    email: td("msg.gotify_method_email"),
    qr: td("msg.gotify_method_qr"),
    sms: td("msg.gotify_method_sms")
  };

  return labels[method] ?? method;
}

function formatDeviceLimit(maxDevices: number): string {
  return maxDevices === 0
    ? td("msg.gotify_unlimited")
    : String(maxDevices);
}

function formatDeviceUsage(
  activeDeviceCount: number,
  maxDevices: number
): string {
  if (maxDevices === 0) {
    return td("msg.active_unlimited", { activeDeviceCount });
  }

  return td("msg.text", { activeDeviceCount, maxDevices });
}

function formatDate(value: Date): string {
  return value.toLocaleString(localeFor(defaultLanguage()), {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_{}[\]<>()#+\-.!|])/g, "\\$1");
}

function formatMarkdownValue(
  value: string | null | undefined,
  fallback: string
): string {
  const normalized = value?.trim();

  return normalized
    ? escapeMarkdown(normalized)
    : fallback;
}

export function buildGuestActivationMessage(
  input: GotifyGuestActivation
): {
  title: string;
  message: string;
  clickUrl?: string;
} {
  const guestType = input.isHolidayGuest
    ? td("msg.holiday_guest")
    : td("msg.standard_guest");

  const isQr = input.registrationMethod === "qr";
  const isAdditionalDevice = input.requestType === "additional";

  const title = isQr
    ? td("msg.guest_wi_fi_qr_access_activated")
    : isAdditionalDevice
      ? td("msg.guest_wi_fi_additional_device_activated")
      : td("msg.guest_wi_fi_access_activated");

  const summary = isQr
    ? td("msg.qr_guest_access_activated_successfully")
    : isAdditionalDevice
      ? td("msg.additional_guest_device_activated_successfully")
      : td("msg.gotify_new_registration_activated");

  const sections = [
    `**${summary}**`
  ];

    sections.push(
      [
        td("msg.guest"),
        `- **${td("msg.gotify_label_name")}:** ${formatMarkdownValue(
          input.fullName,
          td("msg.not_specified")
        )}`,
        `- **${td("msg.gotify_label_email")}:** ${formatMarkdownValue(
          input.email,
          td("msg.not_available")
        )}`,
        `- **${td("msg.gotify_label_mac")}:** ${escapeMarkdown(input.clientMac)}`,
        `- **${td("msg.gotify_label_client_ip")}:** ${formatMarkdownValue(
          input.clientIp,
          td("msg.not_available")
        )}`
      ].join("\n")
    );

  sections.push(
    [
      td("msg.access"),
      `- **${td("msg.gotify_label_method")}:** ${formatRegistrationMethod(
        input.registrationMethod
      )}`,
      `- **${td("msg.gotify_label_guest_type")}:** ${guestType}`,
      `- **${td("msg.gotify_label_duration")}:** ${formatDuration(
        input.accessDurationHours
      )}`,
      td("msg.valid_until", { formatDate: formatDate(input.endsAt) })
    ].join("\n")
  );

  sections.push(
    [
      td("msg.devices"),
      td("msg.active", { formatDeviceUsage: formatDeviceUsage(
        input.activeDeviceCount,
        input.maxDevices
      ) }),
      td("msg.device_limit", { formatDeviceLimit: formatDeviceLimit(
        input.maxDevices
      ) })
    ].join("\n")
  );

  const approvalUrl = holidayApprovalUrl(input);
  if (input.holidayRequested) {
    sections.push(
      [
        td("msg.holiday_request_heading"),
        td("msg.holiday_request_text"),
        approvalUrl ? `[${td("msg.holiday_request_link")}](${approvalUrl})` : td("msg.holiday_request_no_link")
      ].join("\n")
    );
  }

  sections.push(
    [
      td("msg.gotify_reference_heading"),
      td("msg.registration", { registrationId: input.registrationId }),
      td("msg.device", { deviceId: input.deviceId }),
      `- **${td("msg.gotify_label_activated")}:** ${formatDate(input.activatedAt)}`
    ].join("\n")
  );

  return {
    title,
    message: sections.join("\n\n"),
    ...(approvalUrl ? { clickUrl: approvalUrl } : {})
  };
}

/** Link to the compact approval page of the admin UI (internal/VPN only); opening it approves nothing. */
export function holidayApprovalUrl(input: Pick<GotifyGuestActivation, "registrationId" | "holidayRequested">): string | null {
  if (!input.holidayRequested || !config.gotify.adminUrl) return null;
  if (!Number.isSafeInteger(input.registrationId) || input.registrationId < 1) return null;
  return `${config.gotify.adminUrl}/holiday/${input.registrationId}`;
}

export function createGuestActivationNotifier(
  fetcher: GotifyFetch
): SendGuestActivationNotification {
  return async (input) => {
    if (isTestEnvironment()) {
      throw new Error(testTransportBlockedMessage);
    }

    if (!config.gotify.url || !config.gotify.token) {
      return;
    }

    const endpoint = new URL(
      "/message",
      config.gotify.url.replace(/\/+$/, "") + "/"
    );

    endpoint.searchParams.set("token", config.gotify.token);

    const payload = buildGuestActivationMessage(input);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    try {
      const response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          title: payload.title,
          message: payload.message,
          priority: 5,
          extras: {
            "client::display": {
              contentType: "text/markdown"
            },
            ...(payload.clickUrl
              ? { "client::notification": { click: { url: payload.clickUrl } } }
              : {})
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(
          `Gotify returned HTTP ${response.status}`
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  };
}

export const sendGuestActivationNotification =
  createGuestActivationNotifier(fetch);

const BUDGET_ALERT_MIN_GAP_MS = 30 * 60 * 1000;

/** Operator alarm (priority 8) when a shared send budget reaches 80 % or is full; at most one per label+level per 30 min. */
export function createBudgetAlertNotifier(
  fetcher: GotifyFetch,
  now: () => number = Date.now
): (alert: { label: string; level: "warn" | "full"; used: number; maximum: number }) => void {
  const last = new Map<string, number>();
  return (alert) => {
    if (isTestEnvironment() || !config.gotify.url || !config.gotify.token) return;
    const key = `${alert.label}:${alert.level}`;
    const at = now();
    if (at - (last.get(key) ?? -Infinity) < BUDGET_ALERT_MIN_GAP_MS) return;
    last.set(key, at);
    const endpoint = new URL("/message", config.gotify.url.replace(/\/+$/, "") + "/");
    endpoint.searchParams.set("token", config.gotify.token);
    const full = alert.level === "full";
    const label = alert.label in BUDGET_LABELS ? td(BUDGET_LABELS[alert.label]) : alert.label;
    void fetcher(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: td(full ? "msg.budget_alert_title_full" : "msg.budget_alert_title_warning", { label }),
        message: td("msg.budget_alert_used", { label, used: alert.used, maximum: alert.maximum }) +
          td(full ? "msg.budget_alert_hint_full" : "msg.budget_alert_hint_warning"),
        priority: 8
      }),
      signal: AbortSignal.timeout(10_000)
    }).catch(() => undefined);
  };
}

export const sendBudgetAlert = createBudgetAlertNotifier(fetch);
