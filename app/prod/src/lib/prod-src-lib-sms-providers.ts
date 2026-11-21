// List of available SMS providers, selected with SMS_PROVIDER.
//
// To add a provider (see app/docs/SMS_PROVIDERS.md):
//   1. create prod-src-lib-sms-provider-<name>.ts (copy the webhook adapter as a starting point),
//   2. add its settings type to SmsProviderSettings and its definition to `providers` below,
//   3. add tests and document its SMS_<NAME>_* variables in .env.example.
// Nothing else in the portal (registration, database, frontend) needs to change.
import type { SmsProviderDefinition } from "./prod-src-lib-sms-provider.js";
import { sevenSmsProvider, type SevenSmsSettings } from "./prod-src-lib-sms-provider-seven.js";
import { webhookSmsProvider, type WebhookSmsSettings } from "./prod-src-lib-sms-provider-webhook.js";

export type SmsProviderSettings =
  | WebhookSmsSettings
  | SevenSmsSettings;

const providers = [
  webhookSmsProvider,
  sevenSmsProvider
] as const;

export const smsProviderNames: readonly string[] = providers.map((provider) => provider.name);

export function findSmsProvider(name: unknown): SmsProviderDefinition<SmsProviderSettings> | undefined {
  // Each definition only ever receives settings produced by its own readSettings().
  return providers.find((provider) => provider.name === name) as
    SmsProviderDefinition<SmsProviderSettings> | undefined;
}
