import { readTestDatabaseContract } from "../../../prod/src/lib/prod-src-lib-app-mode.js";

export function assertTestDatabase(
  databaseName: string | undefined,
  environment: NodeJS.ProcessEnv = process.env
): string {
  const normalized = databaseName?.trim();
  const expectedDatabase = readTestDatabaseContract(
    environment
  ).database;

  if (normalized !== expectedDatabase) {
    throw new Error(
      "DB tests may only run against the configured test database."
    );
  }

  return normalized;
}
