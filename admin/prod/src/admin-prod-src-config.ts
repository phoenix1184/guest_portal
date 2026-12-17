import { readFileSync } from "node:fs";

function requiredEnv(name: string): string {
  if (name === "POSTGRES_PASSWORD" && process.env.APP_ENV?.trim() === "test") {
    if (process.env.POSTGRES_PASSWORD !== undefined) {
      throw new Error("APP_ENV=test must not set POSTGRES_PASSWORD");
    }
    for (const key of ["POSTGRES_HOST", "POSTGRES_DB", "POSTGRES_USER"]) {
      const actual = process.env[key]?.trim();
      const expected = process.env[`TEST_EXPECTED_${key}`]?.trim();
      if (!actual || !expected || actual !== expected) {
        throw new Error(`APP_ENV=test requires non-empty ${key} matching TEST_EXPECTED_${key}`);
      }
    }
    const port = process.env.POSTGRES_PORT?.trim();
    if (port && (!/^\d+$/.test(port) || !Number.isSafeInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535)) {
      throw new Error("Environment variable POSTGRES_PORT must be a valid port");
    }
    const path = process.env.GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT?.trim();
    if (!path || !path.startsWith("/")) {
      throw new Error("APP_ENV=test requires GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT to be an absolute path");
    }
    let value: string;
    try {
      value = readFileSync(path, "utf8").trim();
    } catch {
      throw new Error("APP_ENV=test could not read PostgreSQL password file");
    }
    if (!value) {
      throw new Error("APP_ENV=test PostgreSQL password file is empty");
    }
    return value;
  }

  const value = process.env[name]?.trim();

  if (!value) {
    // <NAME>_FILE (Docker/Compose secrets); errors name the variable, never the content.
    const path = process.env[`${name}_FILE`]?.trim();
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

  return value;
}

function positiveIntegerEnv(
  name: string,
  fallback: number
): number {
  const raw = process.env[name]?.trim();

  if (!raw) {
    return fallback;
  }

  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      `Environment variable ${name} must be a positive integer.`
    );
  }

  const value = Number(raw);

  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `Environment variable ${name} must be a safe integer.`
    );
  }

  return value;
}

export const config = {
  host: process.env.HOST?.trim() || "0.0.0.0",
  port: positiveIntegerEnv("PORT", 3000),
  postgres: {
    host: requiredEnv("POSTGRES_HOST"),
    port: positiveIntegerEnv("POSTGRES_PORT", 5432),
    database: requiredEnv("POSTGRES_DB"),
    user: requiredEnv("POSTGRES_USER"),
    password: requiredEnv("POSTGRES_PASSWORD")
  },
  qr: {
    publicBaseUrl: requiredEnv("GUEST_PORTAL_QR_PUBLIC_BASE_URL"),
    tokenTtlMinutes: positiveIntegerEnv(
      "QR_TOKEN_TTL_MINUTES",
      15
    ),
    autoRefreshSeconds: positiveIntegerEnv(
      "QR_ADMIN_AUTO_REFRESH_SECONDS",
      5
    )
  }
};

if (config.qr.tokenTtlMinutes > 1440) {
  throw new Error("Environment variable QR_TOKEN_TTL_MINUTES must not exceed 1440.");
}
