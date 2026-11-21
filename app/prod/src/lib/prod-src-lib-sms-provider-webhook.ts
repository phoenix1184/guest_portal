// SMS provider adapter: generic webhook. Connects any SMS service without code changes:
// the portal POSTs a small JSON document to your own endpoint (bridge service, n8n, ...),
// which forwards it to the SMS provider of your choice. Contract: app/docs/SMS_PROVIDERS.md.
//
// Variables: SMS_WEBHOOK_URL, SMS_WEBHOOK_TOKEN (secret, sent as "Authorization: Bearer <token>"),
// SMS_WEBHOOK_ALLOW_HTTP = false (default) | true (plain HTTP, only for an internal Docker network).
import {
  booleanSetting, requiredSetting,
  type SmsProviderDefinition, type SmsProviderEnv
} from "./prod-src-lib-sms-provider.js";

export type WebhookSmsSettings = {
  readonly name: "webhook";
  readonly url: string;
  readonly token: string;
  readonly allowHttp: boolean;
};

const MIN_TOKEN_LENGTH = 16;

function checkUrl(value: string, allowHttp: boolean): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("SMS_WEBHOOK_URL must be an absolute URL"); }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new Error("SMS_WEBHOOK_URL must use https (http only with SMS_WEBHOOK_ALLOW_HTTP=true)");
  }
  if (url.username || url.password || url.hash) {
    throw new Error("SMS_WEBHOOK_URL must not contain credentials or a fragment");
  }
  return url.href;
}

export const webhookSmsProvider: SmsProviderDefinition<WebhookSmsSettings> = {
  name: "webhook",

  readSettings(env: SmsProviderEnv) {
    const allowHttp = booleanSetting(env, "SMS_WEBHOOK_ALLOW_HTTP", false);
    const url = checkUrl(requiredSetting(env, "SMS_WEBHOOK_URL"), allowHttp);
    const token = requiredSetting(env, "SMS_WEBHOOK_TOKEN");
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`SMS_WEBHOOK_TOKEN must contain at least ${MIN_TOKEN_LENGTH} characters`);
    }
    return { name: "webhook", url, token, allowHttp };
  },

  create(settings) {
    if (settings?.name !== "webhook" || typeof settings.token !== "string" ||
        settings.token.length < MIN_TOKEN_LENGTH || typeof settings.url !== "string") {
      throw new Error("Invalid webhook SMS settings");
    }
    const url = checkUrl(settings.url, settings.allowHttp === true);

    return {
      async send(request, http) {
        const response = await http.postJson(url, {
          to: request.to,
          text: request.text,
          reference: request.reference,
          sender: request.sender
        }, { authorization: `Bearer ${settings.token}` });
        const log = { httpStatus: response.status };
        if (response.ok) return { outcome: "accepted", log };
        if (response.status >= 400 && response.status < 500) return { outcome: "rejected", log };
        return { outcome: "unknown", log };
      }
    };
  }
};
