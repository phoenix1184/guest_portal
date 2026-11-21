// SMS provider adapter: seven.io SMS API (https://docs.seven.io/en/rest-api/endpoints/sms).
// Variables: SMS_SEVEN_API_KEY (secret, or SMS_SEVEN_API_KEY_FILE for a Docker secret).
import {
  requiredSetting,
  type SmsProviderDefinition, type SmsProviderLog, type SmsProviderOutcome
} from "./prod-src-lib-sms-provider.js";

// Fixed endpoint only; the configuration never supplies a URL.
export const SEVEN_API_URL = "https://gateway.seven.io/api/sms";

export type SevenSmsSettings = {
  readonly name: "seven";
  readonly apiKey: string;
};

// Return codes for which seven.io definitely did not send the SMS.
const REJECTED_CODES = new Set([
  201, 202, 301, 305, 308, 309, 401, 402, 403,
  407001, 407002, 407003, 407004, 407005, 500, 501, 802, 900, 901, 902, 903
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toCode(value: unknown): number | undefined {
  const code = typeof value === "number" ? value : typeof value === "string" && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(code) ? code : undefined;
}

export const sevenSmsProvider: SmsProviderDefinition<SevenSmsSettings> = {
  name: "seven",

  readSettings(env) {
    return { name: "seven", apiKey: requiredSetting(env, "SMS_SEVEN_API_KEY") };
  },

  create(settings) {
    if (settings?.name !== "seven" || typeof settings.apiKey !== "string" || !settings.apiKey.trim()) {
      throw new Error("Invalid seven.io SMS settings");
    }

    return {
      async send(request, http): Promise<SmsProviderOutcome> {
        const log: SmsProviderLog = {};
        const response = await http.postJson(SEVEN_API_URL, {
          to: request.to,
          text: request.text,
          from: request.sender,
          foreign_id: request.reference.replace(/[^A-Za-z0-9._@-]/g, "").slice(0, 64)
        }, { "X-Api-Key": settings.apiKey });

        log.httpStatus = response.status;
        let data: unknown;
        try { data = await response.json(); } catch { data = undefined; }
        const code = isRecord(data) ? toCode(data.success) : undefined;
        if (code !== undefined) log.providerErrorCode = code;

        if (!response.ok) {
          const definite = (response.status >= 400 && response.status < 500) ||
            (code !== undefined && REJECTED_CODES.has(code));
          return { outcome: definite ? "rejected" : "unknown", log };
        }
        if (code === undefined) return { outcome: "unknown", log };
        if (REJECTED_CODES.has(code)) return { outcome: "rejected", log };
        if (code !== 100 || !isRecord(data) || !Array.isArray(data.messages) || data.messages.length !== 1) {
          return { outcome: "unknown", log };
        }
        const message: unknown = data.messages[0];
        if (!isRecord(message) || typeof message.success !== "boolean") return { outcome: "unknown", log };
        return { outcome: message.success ? "accepted" : "rejected", log };
      }
    };
  }
};
