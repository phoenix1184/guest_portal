import { readFileSync } from "node:fs";

// Contract between the provider-neutral SMS core (prod-src-lib-sms.ts) and one SMS provider adapter.
// A new provider only implements SmsProviderDefinition; see app/docs/SMS_PROVIDERS.md.
//
// The core already handles: SMS on/off, test-mode block, recipient/country policy, sender check,
// timeout, no redirects, no automatic retries and logging without secrets, phone numbers or texts.
// An adapter only builds the provider request and maps the provider reply to an outcome.

/** Environment variables as read from process.env. */
export type SmsProviderEnv = Readonly<Record<string, string | undefined>>;

/** One SMS to send. All values are already validated by the core. */
export type SmsProviderRequest = {
  /** Recipient in E.164 format, e.g. "+41791234567". */
  readonly to: string;
  /** Final message text (contains the one-time code). */
  readonly text: string;
  /** Unique reference of this dispatch: 1-64 characters [A-Za-z0-9_-] (the challenge UUID). */
  readonly reference: string;
  /** Configured sender name or number (SMS_SENDER). */
  readonly sender: string;
};

/** Optional, non-secret details for the dispatch log. Never put tokens, numbers or texts here. */
export type SmsProviderLog = {
  httpStatus?: number;
  providerErrorCode?: number;
  providerMessageErrorCode?: number;
  /** Short status word of the provider, e.g. "Accepted". Anything else is logged as "unrecognized". */
  providerStatus?: string;
  /** Short lowercase word, e.g. "production" or "trial". */
  gateway?: string;
};

/**
 * Result of one dispatch.
 * - accepted: the provider confirmed it will deliver the SMS.
 * - rejected: the provider definitely refused it (e.g. invalid number, no credit). Nothing was sent.
 * - unknown:  it is unclear whether the SMS goes out (timeout, 5xx, unreadable reply).
 *             The guest may still receive and enter the code; the portal never resends automatically.
 */
export type SmsProviderOutcome = {
  outcome: "accepted" | "rejected" | "unknown";
  log?: SmsProviderLog;
};

export type SmsHttpResponse = {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
};

/** HTTP helper given to adapters: POST with JSON, timeout, no redirects. */
export type SmsHttp = {
  postJson(url: string, body: unknown, headers?: Readonly<Record<string, string>>): Promise<SmsHttpResponse>;
};

export interface SmsProvider {
  /** Send one SMS. Throwing counts as "unknown" (never retried). */
  send(request: SmsProviderRequest, http: SmsHttp): Promise<SmsProviderOutcome>;
}

export interface SmsProviderDefinition<S extends { readonly name: string }> {
  /** Value of SMS_PROVIDER that selects this adapter (lowercase letters/digits). */
  readonly name: S["name"];
  /**
   * Read and validate this provider's own variables (SMS_<NAME>_*) at startup.
   * Error messages name the variable, never its value.
   */
  readSettings(env: SmsProviderEnv): S;
  /** Build the adapter from validated settings; throw if they are unusable. */
  create(settings: S): SmsProvider;
}

/**
 * Required, non-empty variable, or the content of the file named by <NAME>_FILE (for Docker
 * secrets). The error names the variable only.
 */
export function requiredSetting(env: SmsProviderEnv, name: string): string {
  const value = env[name]?.trim();
  if (value) return value;
  const path = env[`${name}_FILE`]?.trim();
  if (path) {
    let fromFile: string;
    try {
      fromFile = readFileSync(path, "utf8").trim();
    } catch {
      throw new Error(`Environment variable ${name}_FILE points to a file that cannot be read`);
    }
    if (!fromFile) throw new Error(`Environment variable ${name}_FILE points to an empty file`);
    return fromFile;
  }
  throw new Error(`Missing required environment variable: ${name} (or ${name}_FILE)`);
}

/** Optional true/false variable with a default. */
export function booleanSetting(env: SmsProviderEnv, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

/** Optional variable restricted to a fixed list of values. */
export function choiceSetting<T extends string>(
  env: SmsProviderEnv, name: string, choices: readonly T[], fallback: T
): T {
  const value = env[name]?.trim().toLowerCase() || fallback;
  if (!(choices as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of: ${choices.join(", ")}`);
  }
  return value as T;
}

export function createSmsHttp(transport: typeof fetch, timeoutMs: number): SmsHttp {
  return {
    async postJson(url, body, headers = {}) {
      const target = new URL(url);
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        throw new Error("Unsupported SMS provider URL scheme");
      }
      const response = await transport(url, {
        method: "POST",
        redirect: "error",
        headers: { accept: "application/json", "content-type": "application/json", ...headers },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(body)
      });
      return { status: response.status, ok: response.ok, json: () => response.json() };
    }
  };
}
