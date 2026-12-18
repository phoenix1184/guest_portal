import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import { prepareGuestActivation } from '../../../prod/src/lib/prod-src-lib-guest-activation-prepare.js';
import { claimActivationOperation, authorizeActivationRouterStep, recordActivationRouterUser } from '../../../prod/src/lib/prod-src-lib-guest-activation-claims.js';
import { persistActivationAccess, finishActivationOperation } from '../../../prod/src/lib/prod-src-lib-guest-activation-persist.js';

before(async () => {
  assert.equal(process.env.APP_ENV,'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db,'guest_portal_test');
  assert.equal(identity.role,'guest_portal_test_runner');
});
after(async () => { await pool.end(); });

async function fixture() {
  const client = await pool.connect();
  const registrationId: number = (await client.query(`INSERT INTO public.registrations(email,status,verified_at)
    VALUES($1,'verified',clock_timestamp()) RETURNING id`,['activation-lifecycle-'+randomUUID()+'@example.invalid'])).rows[0].id;
  const addDevice = async () => {
    const mac = '02:'+randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
    return (await client.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,verified_at)
      VALUES($1,$2,'verified',clock_timestamp()) RETURNING id`,[registrationId,mac])).rows[0].id as number;
  };
  let deviceId: number;
  try { deviceId = await addDevice(); }
  catch (error) {
    try { await client.query('DELETE FROM public.registrations WHERE id=$1',[registrationId]); }
    finally { client.release(); }
    throw error;
  }
  return { client,registrationId,deviceId,addDevice,
    async state() { return (await client.query('SELECT * FROM public.guest_activation_operations WHERE registration_id=$1 AND device_id=$2',[registrationId,deviceId])).rows[0]; },
    async ready() {
      await prepareGuestActivation(registrationId,deviceId);
      const claim = await claimActivationOperation(registrationId,deviceId);
      assert.ok(claim);
      await authorizeActivationRouterStep(claim,'create');
      const operation = (await client.query('SELECT mikrotik_username FROM public.guest_activation_operations WHERE id=$1',[claim.operationId])).rows[0];
      await recordActivationRouterUser(claim,{ id:'*A5',username:operation.mikrotik_username });
      return claim;
    },
    async close() {
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM public.guest_activation_operations WHERE registration_id=$1',[registrationId]);
        await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1',[registrationId]);
        await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1',[registrationId]);
        await client.query('DELETE FROM public.registrations WHERE id=$1',[registrationId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(()=>undefined); throw error; }
      finally { client.release(); }
    }
  };
}

test('Activation lifecycle DB: parallel preparation commits exactly one stable operation without reserving a pool connection', async () => {
  const f = await fixture();
  try {
    const ids = await Promise.all(Array.from({ length:8 },()=>prepareGuestActivation(f.registrationId,f.deviceId)));
    assert.equal(new Set(ids).size,1);
    const initial = await f.state();
    assert.equal(initial.status,'prepared');
    assert.equal(initial.router_create_state,'not_started');
    assert.equal(pool.totalCount-pool.idleCount,1);
    assert.equal(await prepareGuestActivation(f.registrationId,f.deviceId),ids[0]);
    assert.deepEqual(await f.state(),initial);
  } finally { await f.close(); }
});

test('Activation lifecycle DB: persist is idempotent and finish clears the claim only after access is persisted', async () => {
  const f = await fixture();
  try {
    const claim = await f.ready();
    await assert.rejects(finishActivationOperation(claim),/ACTIVATION_ACCESS_NOT_PERSISTED/);
    assert.deepEqual(await persistActivationAccess(claim),{ createdNow:true,activeDeviceCount:1 });
    assert.deepEqual(await persistActivationAccess(claim),{ createdNow:false,activeDeviceCount:1 });
    const result = await finishActivationOperation(claim);
    assert.equal(result.status,'ok');
    assert.equal(result.registrationId,f.registrationId);
    assert.equal(result.deviceId,f.deviceId);
    const state = await f.state();
    assert.equal(state.status,'succeeded');
    assert.equal(state.claim_token,null);
    assert.ok(state.completed_at);
    await assert.rejects(persistActivationAccess(claim),/STALE_ACTIVATION_CLAIM/);
    await assert.rejects(finishActivationOperation(claim),/STALE_ACTIVATION_CLAIM/);
    assert.equal((await f.client.query('SELECT count(*)::integer AS count FROM public.hotspot_logins WHERE registration_id=$1',[f.registrationId])).rows[0].count,1);
    assert.equal(pool.totalCount-pool.idleCount,1);
  } finally { await f.close(); }
});

test('Activation lifecycle DB: existing access preserves router identity, encrypted credentials and original deadline', async () => {
  const f = await fixture();
  try {
    const claim = await f.ready();
    await persistActivationAccess(claim);
    await finishActivationOperation(claim);
    const original = (await f.client.query('SELECT * FROM public.hotspot_logins WHERE registration_id=$1',[f.registrationId])).rows[0];
    await f.client.query('DELETE FROM public.guest_activation_operations WHERE id=$1',[claim.operationId]);
    await prepareGuestActivation(f.registrationId,f.deviceId);
    const adopted = await f.state();
    assert.equal(adopted.router_create_state,'confirmed');
    for (const field of ['mikrotik_username','mikrotik_user_id','password_ciphertext','password_iv','password_tag','profile','starts_at','ends_at']) {
      assert.deepEqual(adopted[field],original[field]);
    }
    assert.deepEqual((await f.client.query('SELECT * FROM public.hotspot_logins WHERE registration_id=$1',[f.registrationId])).rows[0],original);
  } finally { await f.close(); }
});

test('Activation lifecycle DB: slot reservation counts prepared operations under the registration lock', async () => {
  const f = await fixture();
  const maximum = config.access.maxDevicesPerAccess;
  try {
    config.access.maxDevicesPerAccess=1;
    const other = await f.addDevice();
    const results = await Promise.allSettled([prepareGuestActivation(f.registrationId,f.deviceId),prepareGuestActivation(f.registrationId,other)]);
    assert.equal(results.filter(value=>value.status==='fulfilled').length,1);
    const denied = results.find(value=>value.status==='rejected');
    assert.ok(denied && denied.status==='rejected');
    assert.equal((denied.reason as {reason?:string}).reason,'device_limit_reached');
    assert.equal((await f.client.query('SELECT count(*)::integer AS count FROM public.guest_activation_operations WHERE registration_id=$1',[f.registrationId])).rows[0].count,1);
  } finally { config.access.maxDevicesPerAccess=maximum; await f.close(); }
});

for (const mode of ['expired','replaced','cancelled'] as const) {
  test('Activation lifecycle DB: '+mode+' claim cannot persist or finalize access', async () => {
    const f = await fixture();
    try {
      const claim = await f.ready();
      if (mode==='expired') await f.client.query("UPDATE public.guest_activation_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[claim.operationId]);
      else if (mode==='replaced') await f.client.query('UPDATE public.guest_activation_operations SET claim_token=$2 WHERE id=$1',[claim.operationId,randomUUID()]);
      else await f.client.query('UPDATE public.guest_activation_operations SET cancellation_requested_at=clock_timestamp() WHERE id=$1',[claim.operationId]);
      await assert.rejects(persistActivationAccess(claim),/STALE_ACTIVATION_CLAIM/);
      await assert.rejects(finishActivationOperation(claim),/STALE_ACTIVATION_CLAIM/);
      assert.equal((await f.client.query('SELECT count(*)::integer AS count FROM public.hotspot_logins WHERE registration_id=$1',[f.registrationId])).rows[0].count,0);
      assert.equal((await f.state()).status,'running');
    } finally { await f.close(); }
  });
}
