export type AppEnv = "production" | "debug" | "test";

export type TestDatabaseContract = {
  host: string;
  database: string;
  user: string;
  passwordFile: string;
};

function readEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string
): string | undefined {
  const value = environment[name];

  if (value === undefined) {
    return undefined;
  }

  return value.trim();
}

function readRequiredEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string
): string {
  const value = readEnvironmentValue(environment, name);

  if (!value) {
    throw new Error(
      `APP_ENV=test requires non-empty ${name}`
    );
  }

  return value;
}

function requireMatchingValue(
  environment: NodeJS.ProcessEnv,
  actualName: string,
  expectedName: string
): string {
  const actual = readRequiredEnvironmentValue(
    environment,
    actualName
  );
  const expected = readRequiredEnvironmentValue(
    environment,
    expectedName
  );

  if (actual !== expected) {
    throw new Error(
      `APP_ENV=test requires ${actualName} to match ${expectedName}`
    );
  }

  return actual;
}

function assertValidPort(
  environment: NodeJS.ProcessEnv,
  name: string
): void {
  const value = readEnvironmentValue(environment, name);

  if (value === undefined || value === "") {
    return;
  }

  if (!/^\d+$/.test(value)) {
    throw new Error(
      `Environment variable ${name} must be a valid port`
    );
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Environment variable ${name} must be a valid port`
    );
  }
}

function readAbsoluteFilePath(
  environment: NodeJS.ProcessEnv,
  name: string
): string {
  const value = readRequiredEnvironmentValue(environment, name);

  if (!value.startsWith("/")) {
    throw new Error(
      `APP_ENV=test requires ${name} to be an absolute path`
    );
  }

  return value;
}

export function readAppEnv(
  environment: NodeJS.ProcessEnv = process.env
): AppEnv {
  const value = readEnvironmentValue(environment, "APP_ENV");

  if (
    value !== "production" &&
    value !== "debug" &&
    value !== "test"
  ) {
    throw new Error(
      "APP_ENV must be one of: production, debug, test"
    );
  }

  return value;
}

export function readTestDatabaseContract(
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseContract {
  return {
    host: requireMatchingValue(
      environment,
      "POSTGRES_HOST",
      "TEST_EXPECTED_POSTGRES_HOST"
    ),
    database: requireMatchingValue(
      environment,
      "POSTGRES_DB",
      "TEST_EXPECTED_POSTGRES_DB"
    ),
    user: requireMatchingValue(
      environment,
      "POSTGRES_USER",
      "TEST_EXPECTED_POSTGRES_USER"
    ),
    passwordFile: readAbsoluteFilePath(
      environment,
      "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
    )
  };
}

export function assertTestModeContract(
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseContract {
  const contract = readTestDatabaseContract(environment);

  assertValidPort(environment, "POSTGRES_PORT");

  if (environment.POSTGRES_PASSWORD !== undefined) {
    throw new Error(
      "APP_ENV=test must not set POSTGRES_PASSWORD"
    );
  }

  return contract;
}
