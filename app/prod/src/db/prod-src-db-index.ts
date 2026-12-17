import pg from "pg";
import type { PoolClient } from "pg";
import { config } from "../prod-src-config.js";
import { attachPoolErrorLogger } from "../lib/prod-src-lib-app-failure-logging.js";
import {
  readPostgresPasswordFromFile
} from "../lib/prod-src-lib-postgres-password.js";
import {
  readTestDatabaseContract
} from "../lib/prod-src-lib-app-mode.js";

const { Pool } = pg;

const password =
  config.appEnv === "test"
    ? readPostgresPasswordFromFile(
        readTestDatabaseContract().passwordFile
      )
    : config.db.password;

/** Connection settings without pool limits (also used for the worker wake-up LISTEN connection). */
export const connectionConfig = {
  host: config.db.host,
  port: config.db.port,
  database: config.db.name,
  user: config.db.user,
  password
};

export const pool = new Pool({
  ...connectionConfig,
  application_name: "guest_portal",
  // Fail fast instead of letting requests hang when the database is unreachable or the pool is
  // exhausted, and bound every statement. Transactions that need other limits keep using
  // SET LOCAL statement_timeout / lock_timeout (e.g. 5 s for registrations, 30 s for cleanup).
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 15_000,
  lock_timeout: 5_000,
  idle_in_transaction_session_timeout: 60_000
});

attachPoolErrorLogger(pool);

/** BEGIN/COMMIT around fn on one pooled client; ROLLBACK and rethrow on any error. */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Tagged template for parameterized SQL: sql`... ${value} ...` -> { text: "... $1 ...", values }. */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): { text: string; values: unknown[] } {
  return { text: strings.reduce((text, part, index) => text + "$" + index + part), values };
}
