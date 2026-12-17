import pg from "pg";

import { config } from "./admin-prod-src-config.js";

export const pool = new pg.Pool({
  host: config.postgres.host,
  port: config.postgres.port,
  database: config.postgres.database,
  user: config.postgres.user,
  password: config.postgres.password,
  max: 5,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
  application_name: "guest_portal_admin",
  // Fail fast instead of letting requests hang when the database is unreachable or the pool is
  // exhausted, and bound every statement. Transactions that need other limits keep using
  // SET LOCAL statement_timeout / lock_timeout (e.g. 5 s for registrations, 30 s for cleanup).
  statement_timeout: 15_000,
  lock_timeout: 5_000,
  idle_in_transaction_session_timeout: 60_000
});

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
