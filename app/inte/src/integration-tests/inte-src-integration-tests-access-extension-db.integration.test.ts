import assert from 'node:assert/strict';
import test,{before,after} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {pool} from '../../../prod/src/db/prod-src-db-index.js';
import {startAccessExtensionWorker,extendRouterExpiryComment,type ExtensionRouter} from '../../../prod/src/lib/prod-src-lib-access-extension-worker.js';

before(async()=>{
  assert.equal(process.env.APP_ENV,'test');
  const row=(await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(row.db,'guest_portal_test');assert.equal(row.role,'guest_portal_test_runner');
});
after(async()=>{await pool.end();});
const logger={info(){},error(){}};
for(const initialLimit of [0,86400]) for(const mode of ['success','conflict','lost-reply'] as const) {
  test('Extension PostgreSQL: '+initialLimit+'/'+mode,{timeout:15000},async()=>{
    const extensionId=randomUUID();let registrationId:number|undefined;
    let limit=initialLimit,sets=0,checks=0;
    try {
      const registration=(await pool.query("INSERT INTO public.registrations(email,status,verified_at,expires_at) VALUES($1,'verified',now(),now()+interval '2 hours') RETURNING id,expires_at",['extension-'+extensionId+'@example.invalid'])).rows[0];
      registrationId=registration.id;
      const previous:Date=registration.expires_at;
      const next=new Date(previous.getTime()+86400000);
      const mac='02:'+randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
      const deviceId:number=(await pool.query("INSERT INTO public.registration_devices(registration_id,client_mac,status,verified_at,activated_at) VALUES($1,$2,'active',now(),now()) RETURNING id",[registrationId,mac])).rows[0].id;
      const username='guest-'+registrationId+'-'+deviceId+'-abcdef12';
      const loginId:number=(await pool.query("INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,profile,starts_at,ends_at) VALUES($1,$2,$3,'*A1','day',now(),$4) RETURNING id",[registrationId,deviceId,username,previous])).rows[0].id;
      await pool.query("INSERT INTO public.guest_access_extensions(id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at) VALUES($1,$2,'extension-db-test',$1,24,$3,$4)",[extensionId,registrationId,previous,next]);
      await pool.query("INSERT INTO public.guest_access_extension_targets(extension_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id,previous_ends_at,new_ends_at) VALUES($1,$2,$3,$4,'*A1',$5,$6)",[extensionId,loginId,deviceId,username,previous,next]);
      let comment='guest-activation:test:'+registrationId+':'+deviceId+' | gp-expiry-v1='+(mode==='conflict'?new Date(next.getTime()+86400000):previous).toISOString();
      const state=async()=>(await pool.query(`SELECT e.status,e.last_error_code,e.completed_at,e.next_attempt_at,t.desired_limit_seconds,t.router_confirmed_at,r.expires_at,h.ends_at,
        (SELECT count(*)::int FROM public.admin_audit_log a WHERE a.action='guest_access_extended' AND a.target_id=r.id::text) AS audits
        FROM public.guest_access_extensions e JOIN public.guest_access_extension_targets t ON t.extension_id=e.id
        JOIN public.registrations r ON r.id=e.registration_id JOIN public.hotspot_logins h ON h.id=t.hotspot_login_id WHERE e.id=$1`,[extensionId])).rows[0];
      const router:ExtensionRouter={
        read:async(name,id)=>{assert.equal(name,username);assert.equal(id,'*A1');return limit;},
        set:async(name,id,seconds)=>{
          assert.equal(name,username);assert.equal(id,'*A1');
          assert.equal(Number((await state()).desired_limit_seconds),seconds);
          sets++;limit=seconds;
        },
        ensureExpiry:async(name,id,oldAt,newAt)=>{
          checks++;assert.equal(name,username);assert.equal(id,'*A1');
          assert.equal(oldAt.getTime(),previous.getTime());assert.equal(newAt.getTime(),next.getTime());
          const row=await state();
          assert.equal(row.expires_at.getTime(),previous.getTime());assert.equal(row.ends_at.getTime(),previous.getTime());
          assert.equal(row.audits,0);
          comment=extendRouterExpiryComment(comment,oldAt,newAt);
          if(mode==='lost-reply'&&checks===1) throw new Error('SIMULATED_LOST_REPLY');
        }
      };
      const run=()=>startAccessExtensionWorker(logger,{once:true,router});
      await run();let row=await state();
      if(mode!=='success') {
        assert.equal(row.status,mode==='conflict'?'needs_review':'retry_pending');
        assert.equal(row.last_error_code,mode==='conflict'?'ROUTER_EXPIRY_CHANGED':'ROUTER_UNAVAILABLE');
        assert.equal(row.completed_at,null);assert.equal(row.router_confirmed_at,null);assert.equal(row.audits,0);
        assert.equal(row.expires_at.getTime(),previous.getTime());assert.equal(row.ends_at.getTime(),previous.getTime());
        if(mode==='conflict') return;
        await pool.query("UPDATE public.guest_access_extensions SET next_attempt_at=now()-interval '1 second' WHERE id=$1",[extensionId]);
        await run();row=await state();
      }
      assert.equal(row.status,'succeeded');assert.equal(row.last_error_code,null);
      assert.ok(row.completed_at instanceof Date);assert.ok(row.router_confirmed_at instanceof Date);
      assert.equal(row.expires_at.getTime(),next.getTime());assert.equal(row.ends_at.getTime(),next.getTime());
      assert.equal(row.audits,1);assert.ok(comment.endsWith('gp-expiry-v1='+next.toISOString()));
      assert.equal(sets,initialLimit===0?0:1);assert.equal(limit,initialLimit===0?0:172800);
      await run();assert.equal((await state()).audits,1);
    } finally {
      if(registrationId!==undefined) {
        await pool.query('DELETE FROM public.guest_access_extensions WHERE registration_id=$1',[registrationId]);
        await pool.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1',[registrationId]);
        await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1',[registrationId]);
        await pool.query('DELETE FROM public.registrations WHERE id=$1',[registrationId]);
        await pool.query("DELETE FROM public.admin_audit_log WHERE action='guest_access_extended' AND target_type='registration' AND target_id=$1",[String(registrationId)]);
      }
    }
  });
}
