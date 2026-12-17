import { isIP } from "node:net";
import { normalizeSmsOtp } from "./prod-src-lib-sms-otp-crypto.js";
import { t } from "./prod-src-lib-i18n.js";

export type SmsOtpMessageInput = {
  guestWifiSsid: string;
  publicBaseUrl: string;
  code: string;
  otpLength: number;
};

export function createSmsOtpMessage(input: SmsOtpMessageInput): string {
  const ssid = input.guestWifiSsid;
  if (typeof ssid !== "string" || !ssid.trim() ||
      Buffer.byteLength(ssid, "utf8") > 32 ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(ssid)) {
    throw new Error("Invalid GUEST_WIFI_SSID for SMS message");
  }
  const code = normalizeSmsOtp(input.code, input.otpLength);
  if (!code || !/[2-9]/.test(code)) {
    throw new Error("Invalid SMS OTP for message");
  }
  if (typeof input.publicBaseUrl !== "string" || !input.publicBaseUrl.trim()) {
    throw new Error("PUBLIC_BASE_URL is required for SMS AutoFill");
  }
  let portalUrl: URL;
  try {
    portalUrl = new URL(input.publicBaseUrl);
  } catch {
    throw new Error("Invalid PUBLIC_BASE_URL for SMS AutoFill");
  }
  const domain = portalUrl.hostname;
  const labels = domain.split(".");
  if (portalUrl.protocol !== "https:" || portalUrl.username || portalUrl.password ||
      portalUrl.port || portalUrl.search || portalUrl.hash ||
      !domain || domain.length > 253 || isIP(domain) !== 0 || labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("PUBLIC_BASE_URL must use HTTPS and a DNS hostname for SMS AutoFill");
  }
  return t("msg.your_sms_code", { ssid, code, domain, code2: code });
}
