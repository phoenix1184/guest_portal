import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { queueExpiredRegistration } from '../../../prod/src/lib/prod-src-lib-expiry-cleanup.js';

after(async () => { await pool.end(); });

async function registration() {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = await pool.query('SELECT current_database() AS db,current_user AS role');
  assert.equal(identity.rows[0].db, 'guest_portal_test');
  const id: number = (await pool.query(
    "INSERT INTO public.registrations(email,status,verified_at,expires_at) VALUES($1,'verified',clock_timestamp()-interval '3 days',clock_timestamp()-interval '2 hours') RETURNING id",
    [`f2-${randomUUID()}@example.invalid`])).rows[0].id;
  return { id, async close() {
    await pool.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [id]);
    await pool.query('DELETE FROM public.guest_access_operation_targets WHERE operation_id IN (SELECT id FROM public.guest_access_operations WHERE registration_id=$1)', [id]);
    await pool.query('DELETE FROM public.guest_access_operations WHERE registration_id=$1', [id]);
    await pool.query('DELETE FROM public.registrations WHERE id=$1', [id]);
    await pool.query("DELETE FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1", [String(id)]);
  } };
}
const operations = async (id: number) => (await pool.query(
  'SELECT id,operation_type,status,requested_by,idempotency_key FROM public.guest_access_operations WHERE registration_id=$1 ORDER BY requested_at,id', [id])).rows;
const pointer = async (id: number) => (await pool.query('SELECT access_revocation_operation_id AS op FROM public.registrations WHERE id=$1', [id])).rows[0].op;

async function reactivate(id: number, opId: string) {
  // what the reactivation worker leaves behind: old operation kept, pointer cleared, new later expiry
  await pool.query("UPDATE public.guest_access_operations SET status='succeeded',completed_at=clock_timestamp() WHERE id=$1", [opId]);
  await pool.query(`UPDATE public.registrations SET status='verified',access_revoked_at=NULL,access_revocation_operation_id=NULL,
    expires_at=clock_timestamp()-interval '30 minutes' WHERE id=$1`, [id]);
}

test('Expiry cleanup F2: a reactivated guest is queued again at the second expiry, once per cycle', async () => {
  const f = await registration();
  try {
    assert.equal(await queueExpiredRegistration(f.id), true);
    const [first] = await operations(f.id);
    assert.equal(first.operation_type, 'revoke_access');
    assert.equal(first.requested_by, 'system:expiry-cleanup');
    await reactivate(f.id, first.id);
    assert.equal(await queueExpiredRegistration(f.id), true, 'second expiry must not hit the unique key');
    const ops = await operations(f.id);
    assert.equal(ops.length, 2);
    assert.notEqual(ops[0].idempotency_key, ops[1].idempotency_key);
    assert.equal(await pointer(f.id), ops[1].id);
    assert.equal(await queueExpiredRegistration(f.id), false, 'same cycle again is a no-op');
    assert.equal((await operations(f.id)).length, 2);
  } finally { await f.close(); }
});

test('Expiry cleanup F2: a registration stuck with an old-format key heals at the next run', async () => {
  const f = await registration();
  try {
    await pool.query(`INSERT INTO public.guest_access_operations(id,registration_id,operation_type,status,requested_by,idempotency_key,completed_at)
      VALUES($1,$2,'revoke_access','succeeded','system:expiry-cleanup',$3,clock_timestamp())`, [randomUUID(), f.id, `expiry:${f.id}`]);
    assert.equal(await queueExpiredRegistration(f.id), true);
    const ops = await operations(f.id);
    assert.equal(ops.length, 2);
    assert.equal(await pointer(f.id), ops.find(o => o.idempotency_key !== `expiry:${f.id}`)!.id);
  } finally { await f.close(); }
});
