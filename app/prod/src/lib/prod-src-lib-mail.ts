import { currentLanguage, localeFor, t } from "./prod-src-lib-i18n.js";
import nodemailer from "nodemailer";

import { config } from "../prod-src-config.js";

type OtpEmailRequestType = "initial" | "additional";

export type SendOtpEmailInput = {
  to: string;
  otpCode: string;
  expiresAt: Date;
  verificationToken: string;
  accessDurationHours: number;
  requestType: OtpEmailRequestType;
  activeDeviceCount?: number;
  remainingDeviceSlots?: number | null;
  accessEndsAt?: Date | null;
};

export type OtpEmailTransport = {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
};

export type SendOtpEmail = (
  input: SendOtpEmailInput
) => Promise<void>;

const testTransportBlockedMessage =
  "External SMTP transport is blocked in APP_ENV=test.";

function isTestEnvironment(): boolean {
  return process.env.APP_ENV?.trim() === "test";
}

const transporter: OtpEmailTransport = nodemailer.createTransport({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.secure,
  requireTLS: config.smtp.starttls,
  auth: {
    user: config.smtp.user,
    pass: config.smtp.pass
  }
});

function formatAccessDuration(hours: number): string {
  if (hours === 24) {
    return t("msg.24_hours");
  }

  if (hours === 24 * 30) {
    return t("msg.30_days");
  }

  if (hours % 24 === 0) {
    const days = hours / 24;

    return days === 1
      ? "1 Tag"
      : t("msg.days_2", { days });
  }

  return t("msg.hours", { hours });
}

function formatDate(value: Date): string {
  return value.toLocaleString(localeFor(currentLanguage()));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function buildVerifyUrl(verificationToken: string): string {
  const verifyUrl = new URL(
    "/email/verify",
    config.verifyPublicBaseUrl.replace(/\/$/, "") + "/"
  );

  verifyUrl.searchParams.set("token", verificationToken);
  // Language of the guest at registration; the confirmation page (other domain) uses it too.
  verifyUrl.searchParams.set("lang", currentLanguage());

  return verifyUrl.toString();
}

function buildInitialEmail(input: {
  otpCode: string;
  expiresText: string;
  durationText: string;
  verifyUrl: string;
}): {
  subject: string;
  text: string;
  html: string;
} {
  const guestWifiSsid = config.guestWifiSsid;
  const safeGuestWifiSsid = escapeHtml(guestWifiSsid);
  const safeOtp = escapeHtml(input.otpCode);
  const safeExpiresText = escapeHtml(input.expiresText);
  const safeDurationText = escapeHtml(input.durationText);
  const safeVerifyUrl = escapeHtml(input.verifyUrl);

  return {
    subject: t("msg.confirm_your_e_mail_guest_wi"),

    text:
      t("msg.your_confirmation_code", { otpCode: input.otpCode }) +
      t("msg.you_can_enter_code_manually_in") +
      t("msg.confirm_your_e_mail_directly_with") +
      `${input.verifyUrl}\n\n` +
      t("msg.important_text") +
      t("msg.stay_connected_after_opening_link", { guestWifiSsid }) +
      t("msg.after_opening_confirmation_link_it_can") +
      t("msg.reload_page_once_afterwards_if_activation") +
      t("msg.after_successful_activation_your_wi_fi", { durationText: input.durationText }) +
      t("msg.code_link_valid_until", { expiresText: input.expiresText }),

    html: `<!doctype html>
<html lang="${currentLanguage()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:24px;background:#f4f7f6;font-family:Arial,sans-serif;color:#1f2937">
  <main style="max-width:560px;margin:0 auto;background:#ffffff;padding:32px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
    <h1 style="margin-top:0;color:#01696f;font-size:24px">
      ${t("html.confirm_guest_wi_fi")}
    </h1>

    <p style="line-height:1.6">
      ${t("html.confirmation_code")}
    </p>

    <p style="margin:24px 0;padding:14px 18px;background:#f4f7f6;border-radius:8px;font-size:28px;font-weight:bold;letter-spacing:4px;text-align:center">
      ${safeOtp}
    </p>

    <p style="line-height:1.6">
      ${t("html.you_can_enter_code_manually_in")}
    </p>

    <p style="margin:28px 0">
      <a
        href="${safeVerifyUrl}"
        style="display:inline-block;background:#01696f;color:#ffffff;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:bold"
      >
        ${t("html.confirm_e_mail_address")}
      </a>
    </p>

    <div style="background:#fff6d9;padding:16px;border-radius:10px;margin:24px 0;line-height:1.6">
      <strong>${t("html.important_2")}</strong><br>
      ${t("html.after_opening_link_stay_connected")}
      <strong>${safeGuestWifiSsid}</strong>${t("html.stay_connected_suffix")}<br><br>
      ${t("html.after_opening_confirmation_link_it_can")}
      <strong>${t("html.5_10_seconds")}</strong> ${t("html.until_next_page_has_loaded_reload")}
    </div>

    <p style="line-height:1.6">
      ${t("html.after_successful_activation_wi_fi_access")}
      <strong>${safeDurationText}</strong> ${t("html.text_2")}
    </p>

    <p style="margin-top:24px;color:#5f6b6b;font-size:14px;line-height:1.5">
      ${t("html.code_link_are_valid_until", { safeExpiresText: safeExpiresText })}
    </p>
  </main>
</body>
</html>`
  };
}

function buildAdditionalDeviceEmail(input: {
  otpCode: string;
  expiresText: string;
  verifyUrl: string;
  activeDeviceCount: number;
  remainingDeviceSlots: number | null;
  accessEndsAt: Date | null;
}): {
  subject: string;
  text: string;
  html: string;
} {
  const guestWifiSsid = config.guestWifiSsid;
  const safeGuestWifiSsid = escapeHtml(guestWifiSsid);
  const safeOtp = escapeHtml(input.otpCode);
  const safeExpiresText = escapeHtml(input.expiresText);
  const safeVerifyUrl = escapeHtml(input.verifyUrl);

  const limitText =
    input.remainingDeviceSlots === null
      ? ""
      : t("msg.further_devices_possible", { remainingDeviceSlots: input.remainingDeviceSlots });

  const accessEndsText = input.accessEndsAt
    ? t("msg.your_existing_access_valid_until", { formatDate: formatDate(
        input.accessEndsAt
      ) })
    : "";

  const htmlLimit = input.remainingDeviceSlots === null
    ? ""
    : t("msg.p_style_line_height_1_6", { remainingDeviceSlots: input.remainingDeviceSlots });

  const htmlAccessEnds = input.accessEndsAt
    ? t("msg.p_style_line_height_1_6_2", { escapeHtml: escapeHtml(
        formatDate(input.accessEndsAt)
      ) })
    : "";

  return {
    subject: t("msg.guest_wi_fi_confirm_additional_device"),

    text:
      t("msg.valid_guest_wi_fi_access_already") +
      t("msg.devices_already_registered", { activeDeviceCount: input.activeDeviceCount }) +
      limitText +
      accessEndsText +
      t("msg.confirm_additional_device_before_expiry_time") +
      `${input.verifyUrl}\n\n` +
      t("msg.alternatively_you_can_enter_code_in") +
      `${input.otpCode}\n\n` +
      t("msg.code_link_valid_until", { expiresText: input.expiresText }),

    html: `<!doctype html>
<html lang="${currentLanguage()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:24px;background:#f4f7f6;font-family:Arial,sans-serif;color:#1f2937">
  <main style="max-width:560px;margin:0 auto;background:#ffffff;padding:32px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
    <h1 style="margin-top:0;color:#01696f;font-size:24px">
      ${t("html.confirm_additional_device")}
    </h1>

    <p style="line-height:1.6">
      ${t("html.valid_guest_wi_fi_access_already")}
    </p>

    <p style="line-height:1.6">
      ${t("html.devices_already_registered")}
      <strong>${input.activeDeviceCount}</strong>
    </p>

    ${htmlLimit}

    ${htmlAccessEnds}

    <p style="line-height:1.6">
      ${t("html.confirm_additional_device_before_expiry_time")}
    </p>

    <p style="margin:24px 0;padding:14px 18px;background:#f4f7f6;border-radius:8px;font-size:28px;font-weight:bold;letter-spacing:4px;text-align:center">
      ${safeOtp}
    </p>

    <p style="line-height:1.6">
      ${t("html.you_can_enter_code_manually_in_2")}
    </p>

    <p style="margin:28px 0">
      <a
        href="${safeVerifyUrl}"
        style="display:inline-block;background:#01696f;color:#ffffff;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:bold"
      >
        ${t("html.confirm_additional_device")}
      </a>
    </p>

    <div style="background:#fff6d9;padding:16px;border-radius:10px;margin:24px 0;line-height:1.6">
      <strong>${t("html.important_2")}</strong><br>
      ${t("html.after_opening_link_stay_connected")}
      <strong>${safeGuestWifiSsid}</strong>${t("html.stay_connected_suffix")}<br><br>
      ${t("html.after_opening_confirmation_link_it_can")}
      <strong>${t("html.5_10_seconds")}</strong> ${t("html.until_next_page_has_loaded_reload")}
    </div>

    <p style="margin-top:24px;color:#5f6b6b;font-size:14px;line-height:1.5">
      ${t("html.code_link_are_valid_until", { safeExpiresText: safeExpiresText })}
    </p>
  </main>
</body>
</html>`
  };
}

export function createOtpEmailSender(
  transport: OtpEmailTransport
): SendOtpEmail {
  return async (input) => {
    if (isTestEnvironment()) {
      throw new Error(testTransportBlockedMessage);
    }

    const verifyUrl = buildVerifyUrl(input.verificationToken);
    const expiresText = formatDate(input.expiresAt);

    const message = input.requestType === "additional"
      ? buildAdditionalDeviceEmail({
          otpCode: input.otpCode,
          expiresText,
          verifyUrl,
          activeDeviceCount: input.activeDeviceCount ?? 0,
          remainingDeviceSlots: input.remainingDeviceSlots ?? null,
          accessEndsAt: input.accessEndsAt ?? null
        })
      : buildInitialEmail({
          otpCode: input.otpCode,
          expiresText,
          durationText: formatAccessDuration(input.accessDurationHours),
          verifyUrl
        });

    await transport.sendMail({
      from: config.smtp.from,
      to: input.to,
      subject: message.subject,
      text: message.text,
      html: message.html
    });
  };
}

export const sendOtpEmail = createOtpEmailSender(transporter);export type EmailDispatchResult =
  | { status: "accepted"; acceptedAt: Date }
  | { status: "rejected" | "outcome_unknown"; acceptedAt: null };

export function createOtpEmailDispatcher(
  transport: OtpEmailTransport
): (input: SendOtpEmailInput) => Promise<EmailDispatchResult> {
  return async (input) => {
    if (isTestEnvironment()) throw new Error(testTransportBlockedMessage);
    let outcome: EmailDispatchResult = { status: "outcome_unknown", acceptedAt: null };
    const sender = createOtpEmailSender({ async sendMail(message) {
      const info = await transport.sendMail(message);
      if (info && typeof info === "object") {
        const result = info as { accepted?: unknown; rejected?: unknown };
        const matches = (value: unknown) => typeof value === "string" &&
          value.trim().toLowerCase() === input.to.trim().toLowerCase();
        const accepted = Array.isArray(result.accepted) && result.accepted.some(matches);
        const rejected = Array.isArray(result.rejected) && result.rejected.some(matches);
        if (accepted && !rejected) outcome = { status: "accepted", acceptedAt: new Date() };
        if (rejected && !accepted) outcome = { status: "rejected", acceptedAt: null };
      }
      return info;
    } });
    try {
      await sender(input);
      return outcome;
    } catch (error) {
      const details = error && typeof error === "object"
        ? error as { responseCode?: unknown; code?: unknown } : {};
      const rejected = (typeof details.responseCode === "number" && Number.isInteger(details.responseCode) &&
        details.responseCode >= 400 && details.responseCode <= 599) ||
        (typeof details.code === "string" && ["EAUTH", "EENVELOPE", "EMESSAGE"].includes(details.code));
      return { status: rejected ? "rejected" : "outcome_unknown", acceptedAt: null };
    }
  };
}

export const dispatchOtpEmail = createOtpEmailDispatcher(transporter);

