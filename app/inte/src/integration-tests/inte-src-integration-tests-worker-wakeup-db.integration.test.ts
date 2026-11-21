import assert from "node:assert/strict";
import test from "node:test";
import { connectionConfig, pool } from "../../../prod/src/db/prod-src-db-index.js";
import { createPgWakeupListener, WORKER_WAKEUP_CHANNEL } from "../../../prod/src/lib/prod-src-lib-worker-pulse.js";

const QUEUE_TABLES = ["admin_audit_log", "guest_access_extensions", "guest_access_operations",
  "guest_access_reactivations", "router_cleanup_jobs", "router_reconciliation_jobs"];

test("Worker wake-up: every queue table has the NOTIFY row trigger", async () => {
  const result = await pool.query<{ table: string }>(`
    SELECT c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = 'guest_portal_work_notify' AND NOT t.tgisinternal ORDER BY 1`);
  assert.deepEqual(result.rows.map((r) => r.table), QUEUE_TABLES);
});

test("Worker wake-up: a committed insert notifies the listener, a rollback does not", async () => {
  // Same connection settings as the pool (in test mode: the test database contract).
  const listener = createPgWakeupListener(connectionConfig);
  let notified = 0;
  await listener.start(() => { notified += 1; }, () => {});
  const wait = async (expected: number) => {
    for (let i = 0; i < 50 && notified < expected; i++) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO public.admin_audit_log (actor_type, action, target_type, result)
        VALUES ('system', 'wakeup_test_rollback', 'system', 'success')`);
      await client.query("ROLLBACK");
    } finally { client.release(); }
    await wait(1);
    assert.equal(notified, 0, "rolled-back work must not wake the workers");

    const inserted = await pool.query<{ id: string }>(`INSERT INTO public.admin_audit_log (actor_type, action, target_type, result)
      VALUES ('system', 'wakeup_test', 'system', 'success') RETURNING id::text`);
    await wait(1);
    assert.equal(notified, 1);
    await pool.query("DELETE FROM public.admin_audit_log WHERE id = $1::bigint", [inserted.rows[0]!.id]);
  } finally {
    await listener.stop();
  }
  assert.equal(WORKER_WAKEUP_CHANNEL, "guest_portal_work");
});

test.after(async () => { await pool.end(); });
