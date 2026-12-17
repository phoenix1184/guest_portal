import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { encryptCredential } from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';
import { claimActivationOperation, authorizeActivationRouterStep, recordActivationRouterUser,
  deferActivationOperation, type ActivationClaim } from '../../../prod/src/lib/prod-src-lib-guest-activation-claims.js';

before(async () => {
  assert.equal(process.env.APP_ENV,'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db,'guest_portal_test');
  assert.equal(identity.role,'guest_portal_test_runner');
});
after(async () => { await pool.end(); });

async function fixture() {
  const client = await pool.connect();
  const id = randomUUID();
  const revokeId = randomUUID();
  let registrationId: number;
  let deviceId: number;
  let username: string;
  try {
    await client.query('BEGIN');
    registrationId = (await client.query(`INSERT INTO public.registrations(email,status,verified_at)
      VALUES($1,'verified',clock_timestamp()) RETURNING id`,['activation-claim-'+id+'@example.invalid'])).rows[0].id;
    const mac = '02:'+randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
    deviceId = (await client.query(`INSERT INTO public.registration_devices
      (registration_id,client_mac,status,verified_at) VALUES($1,$2,'verified',clock_timestamp()) RETURNING id`,[registrationId,mac])).rows[0].id;
    username = `guest-${registrationId}-${deviceId}-${id.replaceAll('-','').slice(0,8)}`;
    const encrypted = encryptCredential(randomBytes(24).toString('base64url'));
    await client.query(`INSERT INTO public.guest_activation_operations
      (id,registration_id,device_id,mikrotik_username,password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'day',clock_timestamp(),clock_timestamp()+interval '1 day')`,
      [id,registrationId,deviceId,username,encrypted.ciphertext,encrypted.iv,encrypted.tag]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    throw error;
  }
  return { client,id,revokeId,registrationId,deviceId,username,
    async state() { return (await client.query('SELECT * FROM public.guest_activation_operations WHERE id=$1',[id])).rows[0]; },
    async claim() {
      const value = await claimActivationOperation(registrationId,deviceId);
      assert.ok(value,'Expected eligible activation claim');
      return value;
    },
    async close() {
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM public.guest_activation_operations WHERE id=$1',[id]);
        await client.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1',[registrationId]);
        await client.query('DELETE FROM public.guest_access_operation_targets WHERE operation_id=$1',[revokeId]);
        await client.query('DELETE FROM public.guest_access_operations WHERE id=$1',[revokeId]);
        await client.query('DELETE FROM public.registration_devices WHERE id=$1',[deviceId]);
        await client.query('DELETE FROM public.registrations WHERE id=$1',[registrationId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
      finally { client.release(); }
    }
  };
}

test('Activation claims DB: eight parallel claims admit one and leave no DB connection or locks held', { timeout:15000 }, async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(Array.from({ length:8 },()=>claimActivationOperation(f.registrationId,f.deviceId)));
    const claims = results.filter((value): value is ActivationClaim=>value!==null);
    assert.equal(claims.length,1);
    assert.equal((await f.state()).attempt_count,1);
    assert.equal(pool.totalCount-pool.idleCount,1,'Only fixture connection may remain checked out');
    await f.client.query('BEGIN');
    try {
      assert.equal((await f.client.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',[f.registrationId])).rows[0].locked,true);
      await f.client.query('SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE NOWAIT',[f.registrationId]);
      await f.client.query('SELECT id FROM public.registration_devices WHERE id=$1 FOR UPDATE NOWAIT',[f.deviceId]);
      await f.client.query('SELECT id FROM public.guest_activation_operations WHERE id=$1 FOR UPDATE NOWAIT',[f.id]);
    } finally { await f.client.query('ROLLBACK'); }
  } finally { await f.close(); }
});

test('Activation claims DB: create intent is durable and an uncertain result never grants another create', async () => {
  const f = await fixture();
  try {
    const claim = await f.claim();
    await assert.rejects(authorizeActivationRouterStep(claim,'login'),/UNSAFE_ACTIVATION_STEP/);
    await authorizeActivationRouterStep(claim,'create');
    assert.equal((await f.state()).router_create_state,'outcome_unknown');
    assert.equal(pool.totalCount-pool.idleCount,1);
    await assert.rejects(authorizeActivationRouterStep(claim,'create'),/UNSAFE_ACTIVATION_STEP/);
    assert.equal(await deferActivationOperation(claim,'ROUTER_TIMEOUT'),true);
    const state = await f.state();
    assert.equal(state.status,'needs_review');
    assert.equal(state.router_create_state,'outcome_unknown');
    assert.equal(state.mikrotik_username,f.username);
    assert.equal(state.claim_token,null);
    assert.equal(await claimActivationOperation(f.registrationId,f.deviceId),null);
  } finally { await f.close(); }
});

test('Activation claims DB: confirmed router identity survives retry while an old token cannot mutate state', async () => {
  const f = await fixture();
  try {
    const first = await f.claim();
    await authorizeActivationRouterStep(first,'create');
    await assert.rejects(recordActivationRouterUser(first,{ id:'*A5',username:'foreign-user' }),/ROUTER_IDENTITY_MISMATCH/);
    await recordActivationRouterUser(first,{ id:'*A5',username:f.username });
    await authorizeActivationRouterStep(first,'login');
    assert.equal(await deferActivationOperation(first,'LOGIN_TIMEOUT'),true);
    assert.equal(await claimActivationOperation(f.registrationId,f.deviceId),null);
    await f.client.query("UPDATE public.guest_activation_operations SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.id]);
    const second = await f.claim();
    assert.equal(second.operationId,first.operationId);
    assert.notEqual(second.claimToken,first.claimToken);
    await assert.rejects(authorizeActivationRouterStep(first,'login'),/STALE_ACTIVATION_CLAIM/);
    assert.equal(await deferActivationOperation(first,'LATE_FAILURE'),false);
    await assert.rejects(authorizeActivationRouterStep(second,'create'),/UNSAFE_ACTIVATION_STEP/);
    await authorizeActivationRouterStep(second,'login');
    assert.equal((await f.state()).mikrotik_user_id,'*A5');
    assert.equal((await f.state()).mikrotik_username,f.username);
  } finally { await f.close(); }
});

for (const mode of ['expired','replaced'] as const) {
  test('Activation claims DB: '+mode+' claim cannot authorize or record a router result', async () => {
    const f = await fixture();
    try {
      const claim = await f.claim();
      if (mode==='expired') await f.client.query("UPDATE public.guest_activation_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[f.id]);
      else await f.client.query('UPDATE public.guest_activation_operations SET claim_token=$2 WHERE id=$1',[f.id,randomUUID()]);
      await assert.rejects(authorizeActivationRouterStep(claim,'create'),/STALE_ACTIVATION_CLAIM/);
      await assert.rejects(recordActivationRouterUser(claim,{ id:'*A5',username:f.username }),/STALE_ACTIVATION_CLAIM/);
      assert.equal(await claimActivationOperation(f.registrationId,f.deviceId),null);
      assert.equal((await f.state()).status,mode==='expired'?'needs_review':'running');
    } finally { await f.close(); }
  });
}

test('Activation claims DB: committed revocation blocks router steps and retains the uncertain operation for cleanup', async () => {
  const f = await fixture();
  try {
    const claim = await f.claim();
    await authorizeActivationRouterStep(claim,'create');
    await f.client.query('BEGIN');
    try {
      await f.client.query('SELECT pg_advisory_xact_lock($1::bigint)',[f.registrationId]);
      await f.client.query(`INSERT INTO public.guest_access_operations(id,registration_id,requested_by,idempotency_key)
        VALUES($1,$2,'activation-claim-test',$1::uuid::text)`,[f.revokeId,f.registrationId]);
      await f.client.query(`UPDATE public.registrations SET status='cancelled',access_revoked_at=clock_timestamp(),
        access_revocation_operation_id=$2 WHERE id=$1`,[f.registrationId,f.revokeId]);
      await f.client.query('COMMIT');
    } catch (error) { await f.client.query('ROLLBACK'); throw error; }
    await assert.rejects(authorizeActivationRouterStep(claim,'lookup'),/STALE_ACTIVATION_CLAIM/);
    await assert.rejects(recordActivationRouterUser(claim,{ id:'*A5',username:f.username }),/STALE_ACTIVATION_CLAIM/);
    assert.equal(await deferActivationOperation(claim,'ACTIVATION_REVOKED'),true);
    const state = await f.state();
    assert.equal(state.status,'cleanup_pending');
    assert.equal(state.router_create_state,'outcome_unknown');
    assert.ok(state.cancellation_requested_at);
    assert.equal(state.claim_token,null);
    assert.equal(await claimActivationOperation(f.registrationId,f.deviceId),null);
  } finally { await f.close(); }
});
