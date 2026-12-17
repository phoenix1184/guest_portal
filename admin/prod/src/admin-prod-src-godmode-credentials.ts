import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const deriveKey = promisify(scrypt);
const configurationError = "GODMODE_CREDENTIAL_CONFIGURATION_INVALID";
export type GodmodeCredentialEnvironment = Readonly<Record<string, string | undefined>>;
export type GodmodeCredentials = Readonly<{
  enabled: boolean;
  verify(password: unknown): Promise<boolean>;
}>;

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 1024 &&
    Buffer.byteLength(value, "utf8") <= 1024 && !/^\s*$/u.test(value) &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

// No HTTP session or authorization is granted here. Routes must enforce both separately.
export function createGodmodeCredentials(
  env: GodmodeCredentialEnvironment = process.env,
  readSecret: (path: string) => string = path => readFileSync(path, "utf8")
): GodmodeCredentials {
  const direct = env.GUESTPORTAL_GODMODE_PASSWORD;
  const path = env.GUESTPORTAL_GODMODE_PASSWORD_FILE?.trim();
  if (direct && path) throw new Error(configurationError);
  if (!direct && !path) {
    return Object.freeze({ enabled: false, async verify(_password: unknown) { return false; } });
  }
  let password: string;
  try {
    if (path) {
      if (!isAbsolute(path)) throw new Error(configurationError);
      password = readSecret(path).replace(/\r?\n$/, "");
    } else {
      password = direct!;
    }
    if (!validPassword(password)) throw new Error(configurationError);
  } catch {
    throw new Error(configurationError);
  }
  const salt = randomBytes(32);
  const expected = scryptSync(password, salt, 32);
  return Object.freeze({
    enabled: true,
    async verify(candidate: unknown): Promise<boolean> {
      if (!validPassword(candidate)) return false;
      try {
        const actual = await deriveKey(candidate, salt, 32) as Buffer;
        try { return timingSafeEqual(actual, expected); }
        finally { actual.fill(0); }
      } catch {
        return false;
      }
    }
  });
}
