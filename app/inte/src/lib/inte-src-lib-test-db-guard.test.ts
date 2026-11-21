import assert from "node:assert/strict";
import test from "node:test";
import { assertTestDatabase } from "./inte-src-lib-test-db-guard.js";

function createTestEnvironment(
  overrides: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  return {
    POSTGRES_HOST: "test-postgres-host",
    POSTGRES_DB: "test-postgres-database",
    POSTGRES_USER: "test-postgres-user",
    TEST_EXPECTED_POSTGRES_HOST: "test-postgres-host",
    TEST_EXPECTED_POSTGRES_DB: "test-postgres-database",
    TEST_EXPECTED_POSTGRES_USER: "test-postgres-user",
    GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT:
      "/run/secrets/test-postgres-password",
    ...overrides
  };
}

test("akzeptiert ausschließlich die konfigurierte Testdatenbank", () => {
  const environment = createTestEnvironment();

  assert.equal(
    assertTestDatabase("test-postgres-database", environment),
    "test-postgres-database"
  );
  assert.equal(
    assertTestDatabase(" test-postgres-database ", environment),
    "test-postgres-database"
  );
});

test("lehnt unerwartete Datenbanknamen ab", () => {
  const environment = createTestEnvironment();

  for (const databaseName of [
    undefined,
    "",
    " ",
    "different-database",
    "postgres"
  ]) {
    assert.throws(
      () => assertTestDatabase(databaseName, environment),
      new Error(
        "DB tests may only run against the configured test database."
      )
    );
  }
});

test("lehnt eine fehlerhafte Testdatenbank-Konfiguration ab", () => {
  assert.throws(
    () =>
      assertTestDatabase(
        "test-postgres-database",
        createTestEnvironment({
          POSTGRES_DB: "test-postgres-database",
          TEST_EXPECTED_POSTGRES_DB: "different-database"
        })
      ),
    new Error(
      "APP_ENV=test requires POSTGRES_DB to match TEST_EXPECTED_POSTGRES_DB"
    )
  );
});
