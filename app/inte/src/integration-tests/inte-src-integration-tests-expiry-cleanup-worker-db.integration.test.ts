import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { EXPIRY_CLEANUP_LOCK, runExpiryCleanupOnce, startExpiryCleanupWorker } from '../../../prod/src/lib/prod-src-lib-expiry-cleanup-worker.js';

// The expiry cleanup runs inside the server (formerly a host cron job). It shares the advisory
// lock with any other cleanup run and never overlaps.
const records: { level: string; data: Record<string, unknown> }[] = [];
const logger = {
  info(data: Record<string, unknown>) { records.push({ level: 'info', data }); },
  error(data: Record<string, unknown>) { records.push({ level: 'error', data }); }
};

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const row = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(row.db, 'guest_portal_test'); assert.equal(row.role, 'guest_portal_test_runner');
});
after(async () => { await pool.end(); });

test('Expiry cleanup worker PostgreSQL: runs once, skips while another run holds the lock', { timeout: 30000 }, async () => {
  records.length = 0;
  const first = await runExpiryCleanupOnce(logger);
  assert.equal(first.ran, true);
  assert.equal(records.some(record => record.level === 'error'), false, JSON.stringify(records));

  const holder = await pool.connect();
  try {
    assert.equal((await holder.query('SELECT pg_try_advisory_lock($1,$2) AS locked', [...EXPIRY_CLEANUP_LOCK])).rows[0].locked, true);
    const blocked = await runExpiryCleanupOnce(logger);
    assert.deepEqual(blocked, { ran: false, queued: 0 });
  } finally {
    await holder.query('SELECT pg_advisory_unlock($1,$2)', [...EXPIRY_CLEANUP_LOCK]);
    holder.release();
  }
  // lock released again: the next run works
  assert.equal((await runExpiryCleanupOnce(logger)).ran, true);
});

test('Expiry cleanup worker: the periodic worker never starts in APP_ENV=test', async () => {
  const stop = await startExpiryCleanupWorker(logger, { intervalMs: 10_000, firstRunMs: 0 });
  await stop();
});
