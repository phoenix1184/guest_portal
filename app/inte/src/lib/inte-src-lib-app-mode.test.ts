import assert from "node:assert/strict";
import test from "node:test";
import {
  assertTestModeContract,
  readAppEnv,
  readTestDatabaseContract
} from "../../../prod/src/lib/prod-src-lib-app-mode.js";

function createTestEnvironment(
  overrides: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  return {
    APP_ENV: "test",
    POSTGRES_HOST: "test-postgres-host",
    POSTGRES_PORT: "5432",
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

test("accepts the supported application environments", () => {
  assert.equal(readAppEnv({ APP_ENV: "production" }), "production");
  assert.equal(readAppEnv({ APP_ENV: "debug" }), "debug");
  assert.equal(readAppEnv({ APP_ENV: "test" }), "test");
});

test("rejects missing and unsupported application environments", () => {
  for (const appEnv of [undefined, "", "development", "prod"]) {
    assert.throws(
      () => readAppEnv({ APP_ENV: appEnv }),
      new Error(
        "APP_ENV must be one of: production, debug, test"
      )
    );
  }
});

test("accepts matching configured PostgreSQL test values", () => {
  const contract = assertTestModeContract(
    createTestEnvironment()
  );

  assert.deepEqual(contract, {
    host: "test-postgres-host",
    database: "test-postgres-database",
    user: "test-postgres-user",
    passwordFile: "/run/secrets/test-postgres-password"
  });
});

test("returns the configured test database configuration", () => {
  assert.deepEqual(
    readTestDatabaseContract(createTestEnvironment()),
    {
      host: "test-postgres-host",
      database: "test-postgres-database",
      user: "test-postgres-user",
      passwordFile: "/run/secrets/test-postgres-password"
    }
  );
});

test("accepts a configurable valid PostgreSQL port in test mode", () => {
  assert.doesNotThrow(() =>
    assertTestModeContract(
      createTestEnvironment({ POSTGRES_PORT: "6543" })
    )
  );
});

test("rejects missing target values for test mode", () => {
  for (const name of [
    "POSTGRES_HOST",
    "POSTGRES_DB",
    "POSTGRES_USER",
    "TEST_EXPECTED_POSTGRES_HOST",
    "TEST_EXPECTED_POSTGRES_DB",
    "TEST_EXPECTED_POSTGRES_USER",
    "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
  ]) {
    assert.throws(
      () =>
        assertTestModeContract(
          createTestEnvironment({ [name]: "" })
        ),
      new RegExp(`APP_ENV=test requires non-empty ${name}`)
    );
  }
});

test("rejects mismatching target values for test mode", () => {
  for (const [actualName, expectedName] of [
    ["POSTGRES_HOST", "TEST_EXPECTED_POSTGRES_HOST"],
    ["POSTGRES_DB", "TEST_EXPECTED_POSTGRES_DB"],
    ["POSTGRES_USER", "TEST_EXPECTED_POSTGRES_USER"]
  ]) {
    assert.throws(
      () =>
        assertTestModeContract(
          createTestEnvironment({
            [actualName]: "different-value"
          })
        ),
      new RegExp(
        `APP_ENV=test requires ${actualName} to match ${expectedName}`
      )
    );
  }
});

test("rejects a relative path to the test password file", () => {
  assert.throws(
    () =>
      assertTestModeContract(
        createTestEnvironment({
          GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT:
            "run/secrets/test-postgres-password"
        })
      ),
    new Error(
      "APP_ENV=test requires GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT to be an absolute path"
    )
  );
});

test("rejects invalid PostgreSQL ports in test mode", () => {
  for (const port of ["0", "65536", "-1", "5432.5", "invalid"]) {
    assert.throws(
      () =>
        assertTestModeContract(
          createTestEnvironment({ POSTGRES_PORT: port })
        ),
      new Error(
        "Environment variable POSTGRES_PORT must be a valid port"
      )
    );
  }
});

test("rejects POSTGRES_PASSWORD in test mode", () => {
  for (const password of ["", "dummy-password"]) {
    assert.throws(
      () =>
        assertTestModeContract(
          createTestEnvironment({
            POSTGRES_PASSWORD: password
          })
        ),
      new Error(
        "APP_ENV=test must not set POSTGRES_PASSWORD"
      )
    );
  }
});
