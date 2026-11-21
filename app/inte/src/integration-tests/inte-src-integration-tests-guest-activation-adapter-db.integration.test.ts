import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { activateGuestWithRouter, type ActivationRouter, type ActivationAccount } from '../../../prod/src/lib/prod-src-lib-guest-activation-adapter.js';

before(async()=>{
  assert.equal(process.env.APP_ENV,'test');
  const row=(await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(row.db,'guest_portal_test'); assert.equal(row.role,'guest_portal_test_runner');
});
after(async()=>{ await pool.end(); });

for (const mode of ['known_start','unknown_start','wrong_mac','missing_mac','wrong_device','expired','revoked','pending_maintenance','router_missing','wrong_router_id','wrong_profile','missing_password','login_failure','changed_during_lookup','lock_busy'] as const) {
  test('Imported resume adapter DB: ' + mode, { concurrency: false, timeout: 30000 }, async () => {
    let registrationId: number | undefined, deviceId: number | undefined, locker: PoolClient | undefined;
    let creates = 0, logins = 0;
    const actor = 'import-resume-' + randomUUID(), secret = 'IMPORT_RESUME_FIXTURE_ONLY';
    const { encryptCredential } = await import('../../../prod/src/lib/prod-src-lib-credential-crypto.js');
    const sealed = encryptCredential(secret), mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
    const deadline = new Date(Date.now() + (mode === 'expired' ? -1000 : 300000));
    const start = mode === 'known_start' ? new Date(Date.now() - 3600000) : null;
    let expectedEnd = deadline, username = '';
    try {
      registrationId = (await pool.query(`INSERT INTO public.registrations(registration_method,status,client_mac,access_duration_hours,expires_at)
        VALUES('router_import','verified',$1,NULL,$2) RETURNING id`, [mac,deadline])).rows[0].id;
      deviceId = (await pool.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type,verified_at,activated_at)
        VALUES($1,$2,'active','router_import',clock_timestamp(),clock_timestamp()) RETURNING id`, [registrationId,mac])).rows[0].id;
      username = `guest-${registrationId}-${deviceId}-${randomUUID().slice(0,8)}`;
      await pool.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,profile,login_method,active,starts_at,ends_at,password_ciphertext,password_iv,password_tag)
        VALUES($1,$2,$3,'*B1','day','router_import',true,$4,$5,$6,$7,$8)`, [registrationId,deviceId,username,start,deadline,mode === 'missing_password' ? null : sealed.ciphertext,sealed.iv,sealed.tag]);
      if (mode === 'revoked') await pool.query(`WITH operation AS (
        INSERT INTO public.guest_access_operations(id,registration_id,idempotency_key,requested_by)
        VALUES($2::uuid,$1::integer,$2::text,'test:import-resume') RETURNING id
      ) UPDATE public.registrations SET access_revoked_at=clock_timestamp(),access_revocation_operation_id=operation.id
        FROM operation WHERE registrations.id=$1`, [registrationId,randomUUID()]);
      if (mode === 'pending_maintenance') await pool.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
        VALUES('authentik_user',$1,'router_maintenance_confirmed','registration',$2,'success',$3::jsonb)`, [actor,String(registrationId),JSON.stringify({ schemaVersion: 1,state: 'needs_review' })]);
      if (mode === 'lock_busy') { locker = await pool.connect(); await locker.query('SELECT pg_advisory_lock($1::bigint)', [registrationId]); }
      const router: ActivationRouter = {
        lookup: async name => {
          assert.equal(name, username);
          if (mode === 'changed_during_lookup') {
            expectedEnd = new Date(deadline.getTime() - 60000);
            await pool.query('UPDATE public.hotspot_logins SET ends_at=$3 WHERE registration_id=$1 AND device_id=$2', [registrationId,deviceId,expectedEnd]);
          }
          return mode === 'router_missing' ? [] : [{ id: mode === 'wrong_router_id' ? '*FF' : '*B1',username,profile: mode === 'wrong_profile' ? 'foreign' : 'day' }];
        },
        create: async () => { creates++; throw new Error('IMPORT_RESUME_MUST_NOT_CREATE'); },
        login: async input => {
          logins++; assert.equal(input.macAddress, mac); assert.equal(input.username, username); assert.equal(input.password, secret);
          if (mode === 'login_failure') throw new Error('PRIVATE_ROUTER_LOGIN_FAILURE');
        }
      };
      const expectedMac = mode === 'missing_mac' ? undefined : mode === 'wrong_mac' ? '06:' + mac.slice(3) : mac;
      const run = () => activateGuestWithRouter(registrationId!,mode === 'wrong_device' ? deviceId! + 1 : deviceId!,router,expectedMac);
      if (mode === 'known_start' || mode === 'unknown_start') {
        const result = await run(); if (result.status !== 'ok') assert.fail('Import resume must succeed');
        assert.equal(result.connection.startsAt, start?.toISOString() ?? null); assert.equal(result.connection.endsAt, deadline.toISOString());
        assert.equal((await run()).status, 'ok'); assert.equal(logins, 2);
        assert.equal(JSON.stringify(result).includes(secret), false);
      } else {
        const failures: Record<string,string> = { wrong_mac: 'IMPORTED_ACCESS_REQUIRES_REVIEW',missing_mac: 'IMPORTED_ACCESS_NOT_AUTHORIZED',wrong_device: 'IMPORTED_ACCESS_REQUIRES_REVIEW',expired: 'IMPORTED_ACCESS_REQUIRES_REVIEW',revoked: 'IMPORTED_ACCESS_REQUIRES_REVIEW',pending_maintenance: 'IMPORTED_ACCESS_REQUIRES_REVIEW',router_missing: 'ROUTER_IDENTITY_MISMATCH',wrong_router_id: 'ROUTER_IDENTITY_MISMATCH',wrong_profile: 'ROUTER_IDENTITY_MISMATCH',missing_password: 'IMPORTED_ACCESS_CREDENTIALS_UNAVAILABLE',login_failure: 'IMPORTED_ACCESS_RESUME_UNCONFIRMED',changed_during_lookup: 'IMPORTED_ACCESS_CHANGED',lock_busy: 'IMPORTED_ACCESS_BUSY' };
        await assert.rejects(run(), error => error instanceof Error && error.message === failures[mode]);
        assert.equal(logins, mode === 'login_failure' ? 1 : 0);
      }
      assert.equal(creates, 0);
      const stored = (await pool.query('SELECT starts_at,ends_at FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$2', [registrationId,deviceId])).rows[0];
      assert.equal(stored.starts_at?.toISOString() ?? null, start?.toISOString() ?? null); assert.equal(stored.ends_at.toISOString(), expectedEnd.toISOString());
      assert.equal((await pool.query('SELECT count(*)::integer AS count FROM public.guest_activation_operations WHERE registration_id=$1', [registrationId])).rows[0].count, 0);
    } finally {
      if (locker) { try { await locker.query('SELECT pg_advisory_unlock($1::bigint)', [registrationId]); } finally { locker.release(); } }
      if (registrationId !== undefined) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`UPDATE public.admin_audit_log SET metadata_json=jsonb_set(metadata_json,'{state}','"cancelled"'::jsonb) WHERE actor_id=$1 AND target_id=$2 AND action='router_maintenance_confirmed'`, [actor,String(registrationId)]);
          await client.query('DELETE FROM public.guest_activation_operations WHERE registration_id=$1', [registrationId]);
          await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [registrationId]);
          await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
          await client.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [registrationId]);
          await client.query('DELETE FROM public.guest_access_operations WHERE registration_id=$1', [registrationId]);
          await client.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]); await client.query('COMMIT');
        } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
      }
    }
  });
}

for (const mode of ['success','login_retry','create_timeout','wrong_profile','revoked'] as const) {
  test('Activation adapter DB: '+mode,async(t)=>{
    let registrationId: number | undefined;
    let creates=0,logins=0;
    let account: ActivationAccount | null=null;
    try {
      registrationId=(await pool.query("INSERT INTO public.registrations(email,status,verified_at) VALUES($1,'verified',clock_timestamp()) RETURNING id",['adapter-'+randomUUID()+'@example.invalid'])).rows[0].id;
      const mac='02:'+randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
      const deviceId: number=(await pool.query("INSERT INTO public.registration_devices(registration_id,client_mac,status,verified_at) VALUES($1,$2,'verified',clock_timestamp()) RETURNING id",[registrationId,mac])).rows[0].id;
      const state=async()=> (await pool.query('SELECT * FROM public.guest_activation_operations WHERE registration_id=$1 AND device_id=$2',[registrationId,deviceId])).rows[0];
      const router: ActivationRouter={
        lookup:async()=> account?[account]:[],
        create:async input=>{
          creates++;
          assert.equal(pool.totalCount-pool.idleCount,0);
          assert.equal((await state()).router_create_state,'outcome_unknown');
          assert.ok(input.password.length>0);
          assert.match(input.limitUptime,/^[1-9][0-9]*s$/);
          const operation=await state();
          const deadline=(await pool.query(`SELECT LEAST(o.ends_at,COALESCE(r.expires_at,o.ends_at)) AS ends_at
            FROM public.guest_activation_operations o JOIN public.registrations r ON r.id=o.registration_id
            WHERE o.id=$1 AND o.registration_id=$2 AND o.device_id=$3`,[operation.id,registrationId,deviceId])).rows[0].ends_at;
          assert.ok(deadline instanceof Date);
          assert.equal(input.comment,`guest-activation:${operation.id}:${registrationId}:${deviceId} | gp-expiry-v1=${deadline.toISOString()}`);
          account={ id:'*A1',username:input.username,profile:input.profile };
          if(mode==='create_timeout') throw new Error('simulated timeout after creation');
          if(mode==='revoked') {
            const revoked=await pool.query(`WITH operation AS (
              INSERT INTO public.guest_access_operations(id,registration_id,idempotency_key,requested_by)
              VALUES($2::uuid,$1::integer,$2::text,'test:activation-adapter') RETURNING id
            ) UPDATE public.registrations SET access_revoked_at=clock_timestamp(),
              access_revocation_operation_id=operation.id FROM operation
              WHERE registrations.id=$1 RETURNING registrations.id`,[registrationId,randomUUID()]);
            assert.equal(revoked.rowCount,1);
            assert.ok((await pool.query('SELECT access_revoked_at FROM public.registrations WHERE id=$1',[registrationId])).rows[0].access_revoked_at);
          }
          return mode==='wrong_profile'?{...account,profile:'foreign'}:account;
        },
        login:async input=>{
          logins++;
          assert.equal(pool.totalCount-pool.idleCount,0);
          assert.equal(input.macAddress,mac);
          assert.equal((await state()).router_create_state,'confirmed');
          if(mode==='login_retry' && logins===1) throw new Error('simulated login failure');
        }
      };
      const run=async()=>{
        t.diagnostic(JSON.stringify({ event:'activation_started',test:mode,creates,logins }));
        try {
          const result=await activateGuestWithRouter(registrationId!,deviceId,router);
          t.diagnostic(JSON.stringify({ event:'activation_returned',test:mode,status:result.status,creates,logins }));
          return result;
        } catch(error) {
          const e=error as { message?:string; code?:string; constraint?:string; stack?:string };
          const message=e.message ?? '';
          const safeMessage=/^[A-Z][A-Z0-9_]{0,63}$/.test(message) || ['simulated timeout after creation','simulated login failure'].includes(message)?message:'REDACTED_UNCLASSIFIED_ERROR';
          const identifier=(value:unknown)=>typeof value==='string' && /^[A-Za-z0-9_]{1,128}$/.test(value)?value:null;
          const snapshot=await pool.query(`SELECT o.status,o.router_create_state,o.last_error_code,
            o.cancellation_requested_at IS NOT NULL AS cancelled,o.claim_token IS NOT NULL AS has_claim,
            r.access_revoked_at IS NOT NULL AS revoked FROM public.registrations r
            LEFT JOIN public.guest_activation_operations o ON o.registration_id=r.id WHERE r.id=$1`,[registrationId]).then(result=>result.rows).catch(()=>null);
          t.diagnostic(JSON.stringify({ event:'activation_rejected',test:mode,creates,logins,message:safeMessage,code:identifier(e.code),constraint:identifier(e.constraint),stack:e.stack?.split('\n').filter(line=>/^\s+at /.test(line)).slice(0,8),snapshot }));
          throw error;
        }
      };
      if(mode==='success') {
        assert.equal((await run()).status,'ok');
        assert.equal((await run()).status,'ok');
        assert.equal(creates,1); assert.equal(logins,2);
        assert.equal((await state()).status,'succeeded');
      } else if(mode==='login_retry') {
        await assert.rejects(run(),/simulated login failure/);
        assert.equal((await state()).status,'retry_pending');
        await pool.query('UPDATE public.guest_activation_operations SET next_attempt_at=clock_timestamp()-interval \'1 second\' WHERE registration_id=$1',[registrationId]);
        assert.equal((await run()).status,'ok');
        assert.equal(creates,1); assert.equal(logins,2);
      } else {
        const expected=mode==='revoked'?'STALE_ACTIVATION_CLAIM':mode==='wrong_profile'?'ROUTER_IDENTITY_MISMATCH':'simulated timeout after creation';
        await assert.rejects(run(),error=>error instanceof Error && error.message===expected);
        const operation=await state();
        assert.equal(operation.status,mode==='revoked'?'cleanup_pending':'needs_review');
        assert.equal(operation.router_create_state,'outcome_unknown');
        assert.equal(logins,0);
        assert.equal((await pool.query('SELECT count(*)::integer AS count FROM public.hotspot_logins WHERE registration_id=$1',[registrationId])).rows[0].count,0);
        if(mode!=='revoked') assert.equal((await run()).status,'not_claimed');
        assert.equal(creates,1);
      }
    } finally {
      if(registrationId!==undefined) {
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('DELETE FROM public.guest_activation_operations WHERE registration_id=$1',[registrationId]);
          await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1',[registrationId]);
          await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1',[registrationId]);
          await client.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1',[registrationId]);
          await client.query('DELETE FROM public.guest_access_operations WHERE registration_id=$1',[registrationId]);
          await client.query('DELETE FROM public.registrations WHERE id=$1',[registrationId]);
          await client.query('COMMIT');
        } catch(error) { await client.query('ROLLBACK'); throw error; }
        finally { client.release(); }
      }
    }
  });
}
