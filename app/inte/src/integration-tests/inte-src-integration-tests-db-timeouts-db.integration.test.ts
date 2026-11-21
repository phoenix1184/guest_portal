import assert from "node:assert/strict";
import test from "node:test";
import { pool } from "../../../prod/src/db/prod-src-db-index.js";

// The pool sets default limits for every session (prod-src-db-index.ts).
test("DB pool: every session has statement, lock and idle-transaction limits", async () => {
  const result = await pool.query<{ statement_timeout: string; lock_timeout: string; idle: string; app: string }>(
    `SELECT current_setting('statement_timeout') AS statement_timeout,
            current_setting('lock_timeout') AS lock_timeout,
            current_setting('idle_in_transaction_session_timeout') AS idle,
            current_setting('application_name') AS app`);
  assert.deepEqual(result.rows[0], { statement_timeout: "15s", lock_timeout: "5s", idle: "1min", app: "guest_portal" });
});

test("DB pool: a statement longer than the default limit is cancelled", async () => {
  await assert.rejects(pool.query("SELECT pg_sleep(16)"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "57014"); // query_canceled (statement_timeout)
    return true;
  });
});

test("DB pool: SET LOCAL inside a transaction still overrides the default", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const inside = await client.query<{ v: string }>("SELECT current_setting('statement_timeout') AS v");
    assert.equal(inside.rows[0]!.v, "30s");
    await client.query("ROLLBACK");
    const after = await client.query<{ v: string }>("SELECT current_setting('statement_timeout') AS v");
    assert.equal(after.rows[0]!.v, "15s");
  } finally {
    client.release();
  }
});

test.after(async () => { await pool.end(); });
