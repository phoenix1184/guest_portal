import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { startGuestAccessWorker } from '../../../prod/src/lib/prod-src-lib-guest-access-worker.js';
import { queueExpiredRegistration } from '../../../prod/src/lib/prod-src-lib-expiry-cleanup.js';
import type { GuestRevocationTransport } from '../../../prod/src/lib/prod-src-lib-guest-revocation.js';

const logger = { info() {}, warn() {}, error() {} };
const empty = () => ({ users: [], sessions: [], cookies: [] });
const clean: GuestRevocationTransport = { async snapshot() { return empty(); }, async remove() { throw new Error('Unexpected removal'); } };
after(async () => { await pool.end(); });

function blockedRouter() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const transport: GuestRevocationTransport = {
    async snapshot() { if (first) { first = false; enter(); await gate; } return empty(); },
    async remove() { throw new Error('Unexpected removal'); }
  };
  return { entered, release, transport };
}

async function fixture() {
  assert.equal(process.env.APP_ENV, 'test');
  const client = await pool.connect();
  const identity = await client.query('SELECT current_database() AS db,current_user AS role');
  assert.equal(identity.rows[0].db, 'guest_portal_test');
  assert.equal(identity.rows[0].role, 'guest_portal_test_runner');
  const operationId = randomUUID();
  let registrationId: number | undefined;
  try {
    await client.query('BEGIN');
    registrationId = (await client.query(
      "INSERT INTO public.registrations(email,status,expires_at) VALUES($1,'cancelled',clock_timestamp()+interval '1 day') RETURNING id",
      [`a5-${operationId}@example.invalid`])).rows[0].id;
    await client.query(`INSERT INTO public.guest_access_operations(id,registration_id,requested_by,idempotency_key)
      VALUES($1::uuid,$2,'a5-test',$3::text)`, [operationId, registrationId, operationId]);
    await client.query(`UPDATE public.registrations SET access_revoked_at=clock_timestamp(),
      access_revocation_operation_id=$2 WHERE id=$1`, [registrationId, operationId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK'); client.release(); throw error;
  }
  assert.ok(registrationId);
  const id = registrationId;
  return { client, id, operationId, async close() {
    try {
      await client.query('BEGIN');
      await client.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [id]);
      await client.query('DELETE FROM public.guest_access_operation_targets WHERE operation_id=$1', [operationId]);
      await client.query('DELETE FROM public.guest_access_operations WHERE id=$1', [operationId]);
      await client.query('DELETE FROM public.registrations WHERE id=$1', [id]);
      await client.query("DELETE FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1", [String(id)]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } };
}

async function exercise(action: (f: Awaited<ReturnType<typeof fixture>>, task: Promise<unknown>) => Promise<void>) {
  const f = await fixture();
  const router = blockedRouter();
  const task = startGuestAccessWorker(logger, { once: true, testTransport: router.transport });
  try {
    await Promise.race([router.entered, task.then(() => { throw new Error('Worker ended before router phase'); })]);
    await action(f, task);
  } finally {
    router.release();
    try { await task; } finally { await f.close(); }
  }
}

async function state(f: Awaited<ReturnType<typeof fixture>>) {
  return (await f.client.query('SELECT status,operation_type,claim_token FROM public.guest_access_operations WHERE id=$1', [f.operationId])).rows[0];
}

test('A5: router wait holds neither pool connection nor registration/operation locks', { timeout: 15000 }, async () => {
  await exercise(async f => {
    assert.equal(pool.totalCount - pool.idleCount, 1, 'Only fixture connection may remain checked out');
    await f.client.query('BEGIN');
    try {
      assert.equal((await f.client.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [f.id])).rows[0].locked, true);
      await f.client.query('SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE NOWAIT', [f.id]);
      await f.client.query('SELECT id FROM public.guest_access_operations WHERE id=$1 FOR UPDATE NOWAIT', [f.operationId]);
    } finally { await f.client.query('ROLLBACK'); }
    assert.equal((await state(f)).status, 'running');
  });
});

test('A5: second worker cannot take a live claim', { timeout: 15000 }, async () => {
  await exercise(async f => {
    let calls = 0;
    await startGuestAccessWorker(logger, { once: true, testTransport: { ...clean, async snapshot() { calls++; return empty(); } } });
    assert.equal(calls, 0);
    assert.equal((await state(f)).status, 'running');
  });
});

for (const mode of ['admin-equivalent', 'expiry'] as const) {
  test(mode === 'expiry'
    ? 'A5: expiry preserves a running revocation and deletes only after successful revocation and retention'
    : 'A5: admin-equivalent deletion upgrade invalidates old worker and is recoverable', { timeout: 15000 }, async () => {
    const f = await fixture();
    const router = blockedRouter();
    const task = startGuestAccessWorker(logger, { once: true, testTransport: router.transport });
    try {
      await Promise.race([router.entered, task.then(() => { throw new Error('No router phase'); })]);
      if (mode === 'expiry') {
        await f.client.query("UPDATE public.registrations SET expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1", [f.id]);
        assert.equal(await queueExpiredRegistration(f.id), false, 'Running revocation must not be replaced');
        assert.equal((await state(f)).status, 'running');
        assert.equal((await state(f)).operation_type, 'revoke_access');
        router.release(); await task;
        assert.equal((await state(f)).status, 'succeeded');
        assert.equal((await state(f)).operation_type, 'revoke_access');
        assert.equal(await queueExpiredRegistration(f.id), false, 'Retention window must prevent early deletion');
        assert.equal((await f.client.query('SELECT id FROM public.registrations WHERE id=$1', [f.id])).rowCount, 1);
        await f.client.query("UPDATE public.registrations SET expires_at=clock_timestamp()-interval '11 days' WHERE id=$1", [f.id]);
        assert.equal(await queueExpiredRegistration(f.id), true);
      } else {
        await f.client.query('BEGIN');
        await f.client.query("SET LOCAL lock_timeout='1s'");
        await f.client.query('SELECT pg_advisory_xact_lock($1::bigint)', [f.id]);
        await f.client.query('SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE', [f.id]);
        await f.client.query(`UPDATE public.guest_access_operations SET operation_type='delete_guest',status='pending',
          requested_by='a5-admin',attempt_count=0,claim_token=NULL,lease_until=NULL,completed_at=NULL,
          next_attempt_at=NULL,last_error_code=NULL WHERE id=$1`, [f.operationId]);
        await f.client.query('COMMIT');
      }
      router.release(); await task;
      assert.equal((await state(f)).status, 'pending');
      assert.equal((await state(f)).operation_type, 'delete_guest');
      assert.equal((await f.client.query('SELECT access_revoked_at FROM public.registrations WHERE id=$1', [f.id])).rowCount, 1);
      await startGuestAccessWorker(logger, { once: true, testTransport: clean });
      assert.equal((await f.client.query('SELECT id FROM public.registrations WHERE id=$1', [f.id])).rowCount, 0);
    } finally {
      await f.client.query('ROLLBACK').catch(() => undefined);
      router.release();
      try { await task; } finally { await f.close(); }
    }
  });
}

for (const mode of ['expired', 'replaced'] as const) {
  test('A5: ' + mode + ' claim cannot finalize or overwrite current state', { timeout: 15000 }, async () => {
    const f = await fixture();
    const router = blockedRouter();
    const task = startGuestAccessWorker(logger, { once: true, testTransport: router.transport });
    try {
      await Promise.race([router.entered, task.then(() => { throw new Error('No router phase'); })]);
      const replacement = randomUUID();
      await f.client.query('BEGIN');
      await f.client.query('SELECT pg_advisory_xact_lock($1::bigint)', [f.id]);
      if (mode === 'expired') await f.client.query("UPDATE public.guest_access_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.operationId]);
      else await f.client.query('UPDATE public.guest_access_operations SET claim_token=$2::uuid WHERE id=$1', [f.operationId, replacement]);
      await f.client.query('COMMIT');
      router.release(); await task;
      assert.equal((await state(f)).status, 'running');
      if (mode === 'replaced') assert.equal((await state(f)).claim_token, replacement);
      assert.ok((await f.client.query('SELECT access_revoked_at FROM public.registrations WHERE id=$1', [f.id])).rows[0].access_revoked_at);
      if (mode === 'expired') {
        await startGuestAccessWorker(logger, { once: true, testTransport: clean });
        assert.equal((await state(f)).status, 'succeeded');
      }
    } finally {
      await f.client.query('ROLLBACK').catch(() => undefined);
      router.release();
      try { await task; } finally { await f.close(); }
    }
  });
}

test('A5: router failure schedules retry and retains activation denial', { timeout: 15000 }, async () => {
  const f = await fixture();
  try {
    await startGuestAccessWorker(logger, { once: true, testTransport: { ...clean, async snapshot() { throw new Error('ROUTER_UNAVAILABLE'); } } });
    assert.equal((await state(f)).status, 'retry_pending');
    assert.ok((await f.client.query('SELECT access_revoked_at FROM public.registrations WHERE id=$1', [f.id])).rows[0].access_revoked_at);
  } finally { await f.close(); }
});
