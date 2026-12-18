import { pool } from '../db/prod-src-db-index.js';
import type { WorkerPulse } from "./prod-src-lib-worker-pulse.js";
import { config } from '../prod-src-config.js';
import { createMikrotikFetch } from './prod-src-lib-mikrotik-tls-transport.js';
import { readMikrotikTlsConfig } from './prod-src-lib-mikrotik-tls-config.js';

export type ExtensionRouter = {
  read(username:string,id:string):Promise<number>;
  set(username:string,id:string,seconds:number):Promise<void>;
  ensureExpiry(username:string,id:string,previous:Date,next:Date):Promise<void>;
  /** Holiday approval only: switch the account to the holiday profile and confirm it. */
  ensureProfile?(username:string,id:string,profile:string):Promise<void>;
};
/** Router profile of holiday guests (same as on activation). */
export const HOLIDAY_PROFILE='holiday';
export function extendRouterExpiryComment(comment:unknown,previousEndsAt:Date,newEndsAt:Date):string {
  const previous=previousEndsAt.getTime();
  const next=newEndsAt.getTime();
  if (!Number.isFinite(previous) || !Number.isFinite(next) || next<=previous) {
    throw new Error('INVALID_ROUTER_EXPIRY');
  }
  if (typeof comment!=='string' || comment.length>4096) throw new Error('INVALID_ROUTER_COMMENT');
  const marker='gp-expiry-v1=';
  const start=comment.indexOf(marker);
  if (start===-1) {
    if (comment.includes('gp-expiry-')) throw new Error('ROUTER_EXPIRY_CHANGED');
    return comment+(comment?' | ':'')+marker+newEndsAt.toISOString();
  }
  if (comment.indexOf(marker,start+marker.length)!==-1 ||
      (start!==0 && comment.slice(start-3,start)!==' | ')) throw new Error('ROUTER_EXPIRY_CHANGED');
  const valueStart=start+marker.length;
  const value=comment.slice(valueStart,valueStart+24);
  const suffix=comment.slice(valueStart+24);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      (value!==previousEndsAt.toISOString() && value!==newEndsAt.toISOString()) ||
      (suffix!=='' && !suffix.startsWith(' | ')) ||
      comment.slice(0,start).includes('gp-expiry-') || suffix.includes('gp-expiry-')) {
    throw new Error('ROUTER_EXPIRY_CHANGED');
  }
  return comment.slice(0,valueStart)+newEndsAt.toISOString()+suffix;
}
type Logger = { info(data:Record<string,unknown>,message:string):void; error(data:Record<string,unknown>,message:string):void; warn?(data:Record<string,unknown>,message:string):void; debug?(data:Record<string,unknown>,message:string):void };
export function parseRouterDuration(value:unknown):number {
  if (typeof value!=='string' || !value || value.length>80) throw new Error('INVALID_ROUTER_LIMIT');
  const clock=/^(?:(\d+)w)?(?:(\d+)d)?(\d+):(\d{2}):(\d{2})$/.exec(value);
  let seconds:number;
  if (clock) {
    if (Number(clock[4])>59 || Number(clock[5])>59) throw new Error('INVALID_ROUTER_LIMIT');
    seconds=Number(clock[1]||0)*604800+Number(clock[2]||0)*86400+Number(clock[3])*3600+Number(clock[4])*60+Number(clock[5]);
  } else {
    const parts=/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
    if (!parts || !parts.slice(1).some(v=>v!==undefined)) throw new Error('INVALID_ROUTER_LIMIT');
    seconds=parts.slice(1).reduce((sum,v,index)=>sum+Number(v||0)*[604800,86400,3600,60,1][index]!,0);
  }
  if (!Number.isSafeInteger(seconds) || seconds<1 || seconds>2147483647) throw new Error('INVALID_ROUTER_LIMIT');
  return seconds;
}
export function parseRouterLimit(value:unknown):number {
  if (value===undefined || value==='' || value==='0s' || value==='00:00:00' || value==='0:00:00') return 0;
  return parseRouterDuration(value);
}

export function createExtensionRouter():ExtensionRouter {
  const transport=createMikrotikFetch(config.mikrotik.baseUrl,readMikrotikTlsConfig(config.mikrotik.baseUrl));
  const base=config.mikrotik.baseUrl.replace(/\/+$/,'');
  const authorization='Basic '+Buffer.from(config.mikrotik.username+':'+config.mikrotik.password).toString('base64');
  async function request(path:string,method:string,body:unknown) {
    if (process.env.APP_ENV?.trim()==='test') throw new Error('LIVE_TRANSPORT_BLOCKED');
    const response=await transport(base+path,{method,redirect:'error',headers:{Authorization:authorization,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('ROUTER_UNAVAILABLE');
    return response;
  }
  const readAccount=async(username:string,id:string)=>{
    if (!/^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(username) || !/^\*[a-fA-F0-9]+$/.test(id) || id==='*0') throw new Error('ROUTER_IDENTITY_MISMATCH');
    const response=await request('/ip/hotspot/user/print','POST',{'.proplist':['.id','name','limit-uptime','comment','profile'],'.query':['name='+username]});
    const rows:unknown=await response.json();
    if (!Array.isArray(rows) || rows.length!==1 || !rows[0] || rows[0]['.id']!==id || rows[0].name!==username) throw new Error('ROUTER_IDENTITY_MISMATCH');
    return {limit:parseRouterLimit(rows[0]['limit-uptime']),comment:rows[0].comment??'',profile:rows[0].profile};
  };
  const read=async(username:string,id:string)=>(await readAccount(username,id)).limit;
  return {read,ensureExpiry:async(username,id,previous,next)=>{
    const before=await readAccount(username,id);
    const comment=extendRouterExpiryComment(before.comment,previous,next);
    if (before.comment!==comment) {
      await request('/ip/hotspot/user/'+encodeURIComponent(id),'PATCH',{comment});
    }
    const after=await readAccount(username,id);
    if (after.comment!==comment) throw new Error('ROUTER_UPDATE_UNCONFIRMED');
    if (after.limit!==before.limit) throw new Error('ROUTER_LIMIT_CHANGED');
  },ensureProfile:async(username,id,profile)=>{
    if (typeof profile!=='string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(profile)) throw new Error('INVALID_ROUTER_PROFILE');
    const before=await readAccount(username,id);
    if (before.profile!==profile) await request('/ip/hotspot/user/'+encodeURIComponent(id),'PATCH',{profile});
    const after=await readAccount(username,id);
    if (after.profile!==profile) throw new Error('ROUTER_UPDATE_UNCONFIRMED');
    if (after.limit!==before.limit || after.comment!==before.comment) throw new Error('ROUTER_LIMIT_CHANGED');
  },set:async(username,id,seconds)=>{
    await read(username,id);
    if (!Number.isSafeInteger(seconds) || seconds<1 || seconds>2147483647) throw new Error('INVALID_ROUTER_LIMIT');
    await request('/ip/hotspot/user/'+encodeURIComponent(id),'PATCH',{'limit-uptime':seconds+'s'});
  }};
}

export async function startAccessExtensionWorker(logger:Logger,options:{once?:boolean;router?:ExtensionRouter;pulse?:WorkerPulse}={}) {
  const test=process.env.APP_ENV?.trim()==='test';
  if (options.router && (!test || options.once!==true)) throw new Error('TEST_TRANSPORT_REQUIRES_TEST_ONCE');
  if (test && !options.router) return async()=>{};
  await pool.query('SELECT id,status FROM public.guest_access_extensions LIMIT 0');
  const router=options.router??createExtensionRouter();
  let stopped=false;
  let active:Promise<void>|undefined;
  async function processQueue() {
    const candidates=await pool.query(`SELECT id,registration_id FROM public.guest_access_extensions
      WHERE status='pending' OR (status='retry_pending' AND next_attempt_at<=now()) ORDER BY requested_at,id LIMIT 10`);
    if (candidates.rows.length) options.pulse?.markBusy();
    for (const candidate of candidates.rows) {
      if (stopped) break;
      const client=await pool.connect();
      const startedAt=Date.now();
      const identity={component:'guest_extension',registrationId:candidate.registration_id,extensionId:candidate.id};
      function log(level:'info'|'warn'|'error'|'debug',event:string,fields:Record<string,unknown>):void {
        try {logger[level]?.({...identity,event,...fields,durationMs:Date.now()-startedAt},'Guest extension event');}
        catch {/* Logging cannot change the operation outcome. */}
      }
      let phase='validate';
      let locked=false;
      let broken=false;
      try {
        // Session lock survives commits of fixed router targets, but not a lost connection.
        const lock=await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked',[candidate.registration_id]);
        locked=lock.rows[0].locked;
        if (!locked) continue;
        const operations=await client.query(`SELECT e.*,r.status AS registration_status,r.access_revoked_at,r.expires_at AS registration_expires_at,
          r.holiday_requested_at,r.holiday_decision,
          GREATEST(r.expires_at,(SELECT MAX(h.ends_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id)) AS current_deadline
          FROM public.guest_access_extensions e JOIN public.registrations r ON r.id=e.registration_id
          WHERE e.id=$1 AND (e.status='pending' OR (e.status='retry_pending' AND e.next_attempt_at<=now()))`,[candidate.id]);
        const operation=operations.rows[0];
        if (!operation) continue;
        log('info','guest_access_extension_started',{phase,outcome:'started',attempt:operation.attempt_count+1});
        if (operation.registration_status!=='verified' || operation.access_revoked_at!==null ||
            new Date(operation.current_deadline).getTime()<=Date.now()) {
          await client.query("UPDATE public.guest_access_extensions SET status='cancelled',next_attempt_at=NULL,last_error_code='ACCESS_NO_LONGER_VALID',updated_at=now() WHERE id=$1",[candidate.id]);
          log('warn','guest_access_extension_cancelled',{phase,outcome:'cancelled',errorCode:'ACCESS_NO_LONGER_VALID'});
          continue;
        }
        if (new Date(operation.current_deadline).getTime()!==new Date(operation.previous_expires_at).getTime()) throw new Error('ACCESS_CHANGED');
        if (!['extend','holiday_approval'].includes(operation.kind??'extend')) throw new Error('ACCESS_CHANGED');
        const holiday=operation.kind==='holiday_approval';
        if (holiday && (operation.holiday_requested_at==null || operation.holiday_decision!=null)) throw new Error('ACCESS_CHANGED');
        const activating=await client.query("SELECT id FROM public.guest_activation_operations WHERE registration_id=$1 AND status NOT IN ('succeeded','cancelled') LIMIT 1",[candidate.registration_id]);
        if (activating.rowCount) throw new Error('ACTIVATION_IN_PROGRESS');
        const targets=await client.query('SELECT * FROM public.guest_access_extension_targets WHERE extension_id=$1 ORDER BY hotspot_login_id',[candidate.id]);
        const logins=await client.query('SELECT id,device_id,mikrotik_username,mikrotik_user_id,ends_at FROM public.hotspot_logins WHERE registration_id=$1 AND active=true ORDER BY id',[candidate.registration_id]);
        if (!targets.rowCount || targets.rowCount!==logins.rowCount) throw new Error('ACCESS_CHANGED');
        for (const target of targets.rows) {
          const login=logins.rows.find(row=>row.id===target.hotspot_login_id);
          if (!login || login.device_id!==target.device_id || login.mikrotik_username!==target.mikrotik_username || login.mikrotik_user_id!==target.mikrotik_user_id ||
              new Date(login.ends_at).getTime()!==new Date(target.previous_ends_at).getTime()) throw new Error('ACCESS_CHANGED');
        }
        await client.query('UPDATE public.guest_access_extensions SET attempt_count=attempt_count+1,updated_at=now() WHERE id=$1',[candidate.id]);
        phase='router_update';
        log('debug','guest_access_extension_scope',{phase,devices:targets.rows.length,durationHours:operation.duration_hours});
        const budgetEnd=Date.now()+60000;
        for (const target of targets.rows) {
          if (Date.now()>=budgetEnd) throw new Error('ROUTER_UNAVAILABLE');
          if (!new RegExp('^guest-'+candidate.registration_id+'-'+target.device_id+'-[a-f0-9]{8}$').test(target.mikrotik_username)) throw new Error('ROUTER_IDENTITY_MISMATCH');
          const current=await router.read(target.mikrotik_username,target.mikrotik_user_id);
          const previousExpiry=new Date(Math.min(new Date(target.previous_ends_at).getTime(),
            new Date(operation.registration_expires_at??target.previous_ends_at).getTime()));
          const nextExpiry=new Date(Math.min(new Date(target.new_ends_at).getTime(),new Date(operation.new_expires_at).getTime()));
          const ensureExpiry=()=>router.ensureExpiry(target.mikrotik_username,target.mikrotik_user_id,previousExpiry,nextExpiry);
          const ensureHolidayProfile=async()=>{
            if (!holiday) return;
            if (!router.ensureProfile) throw new Error('ROUTER_UNAVAILABLE');
            await router.ensureProfile(target.mikrotik_username,target.mikrotik_user_id,HOLIDAY_PROFILE);
          };
          if (target.desired_limit_seconds===null && target.router_confirmed_at && current!==0) {
            throw new Error('ROUTER_LIMIT_CHANGED');
          }
          if (current===0) {
            if (target.desired_limit_seconds!==null) throw new Error('ROUTER_LIMIT_CHANGED');
            await ensureExpiry();
            await ensureHolidayProfile();
            await client.query('UPDATE public.guest_access_extension_targets SET router_confirmed_at=now() WHERE extension_id=$1 AND hotspot_login_id=$2',[candidate.id,target.hotspot_login_id]);
            continue;
          }
          const delta=operation.duration_hours*3600;
          const desired=target.desired_limit_seconds===null?current+delta:Number(target.desired_limit_seconds);
          if (!Number.isSafeInteger(desired) || desired>2147483647) throw new Error('INVALID_ROUTER_LIMIT');
          if (target.desired_limit_seconds===null) {
            // Durable before PATCH: an unknown PATCH result must never add the duration twice.
            await client.query('UPDATE public.guest_access_extension_targets SET desired_limit_seconds=$3 WHERE extension_id=$1 AND hotspot_login_id=$2',[candidate.id,target.hotspot_login_id,desired]);
          }
          if (current!==desired && current!==desired-delta) throw new Error('ROUTER_LIMIT_CHANGED');
          if (current!==desired) await router.set(target.mikrotik_username,target.mikrotik_user_id,desired);
          if (await router.read(target.mikrotik_username,target.mikrotik_user_id)!==desired) throw new Error('ROUTER_UPDATE_UNCONFIRMED');
          await ensureExpiry();
          await ensureHolidayProfile();
          await client.query('UPDATE public.guest_access_extension_targets SET router_confirmed_at=now() WHERE extension_id=$1 AND hotspot_login_id=$2',[candidate.id,target.hotspot_login_id]);
        }
        phase='database_commit';
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout='15s'");
        for (const target of targets.rows) {
          const updated=await client.query(`UPDATE public.hotspot_logins SET ends_at=$3,profile=CASE WHEN $5 THEN $6 ELSE profile END
            WHERE id=$1 AND registration_id=$2 AND active=true AND ends_at=$4 RETURNING id`,
            [target.hotspot_login_id,candidate.registration_id,target.new_ends_at,target.previous_ends_at,holiday,HOLIDAY_PROFILE]);
          if (updated.rowCount!==1) throw new Error('ACCESS_CHANGED');
          // Keep the operation profile equal to the login profile, or a later re-login fails the identity check.
          await client.query(`UPDATE public.guest_activation_operations SET ends_at=$3,profile=CASE WHEN $6 THEN $7 ELSE profile END,updated_at=now()
            WHERE registration_id=$1 AND device_id=$2 AND mikrotik_username=$4 AND mikrotik_user_id=$5 AND status='succeeded'`,
            [candidate.registration_id,target.device_id,target.new_ends_at,target.mikrotik_username,target.mikrotik_user_id,holiday,HOLIDAY_PROFILE]);
        }
        const updated=await client.query(`UPDATE public.registrations SET expires_at=$2,updated_at=now()
          WHERE id=$1 AND status='verified' AND access_revoked_at IS NULL RETURNING id`,[candidate.registration_id,operation.new_expires_at]);
        if (updated.rowCount!==1) throw new Error('ACCESS_CHANGED');
        if (holiday) {
          const approved=await client.query(`UPDATE public.registrations SET is_holiday_guest=true,access_duration_hours=720,
            holiday_decision='approved',holiday_decided_at=now(),holiday_decided_by=$2,updated_at=now()
            WHERE id=$1 AND holiday_requested_at IS NOT NULL AND holiday_decision IS NULL RETURNING id`,
            [candidate.registration_id,operation.requested_by]);
          if (approved.rowCount!==1) throw new Error('ACCESS_CHANGED');
        }
        await client.query("UPDATE public.guest_access_extensions SET status='succeeded',next_attempt_at=NULL,last_error_code=NULL,completed_at=now(),updated_at=now() WHERE id=$1",[candidate.id]);
        await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('system',$1,$4,'registration',$2,'success',$3::jsonb)`,
          [operation.requested_by,String(candidate.registration_id),JSON.stringify({extensionId:candidate.id,kind:operation.kind??'extend',durationHours:operation.duration_hours,previousExpiresAt:operation.previous_expires_at,newExpiresAt:operation.new_expires_at}),
           holiday?'guest_holiday_approved':'guest_access_extended']);
        await client.query('COMMIT');
        log('info','guest_access_extended',{phase:'completed',outcome:'succeeded',devices:targets.rows.length,
          durationHours:operation.duration_hours,routerChanged:true,databaseChanged:true});
      } catch(error) {
        await client.query('ROLLBACK').catch(()=>{broken=true;});
        if (locked && !broken) {
          const reason=error instanceof Error?error.message:'';
          const reviewCodes=['ACCESS_CHANGED','ROUTER_IDENTITY_MISMATCH','INVALID_ROUTER_LIMIT','ROUTER_LIMIT_CHANGED','INVALID_ROUTER_EXPIRY','INVALID_ROUTER_COMMENT','ROUTER_EXPIRY_CHANGED','INVALID_ROUTER_PROFILE'];
          const code=[...reviewCodes,'ACTIVATION_IN_PROGRESS'].includes(reason)?reason:'ROUTER_UNAVAILABLE';
          const review=reviewCodes.includes(code);
          const persisted=await client.query(`UPDATE public.guest_access_extensions SET status=CASE WHEN $3 OR attempt_count>=10 THEN 'needs_review' ELSE 'retry_pending' END,
            next_attempt_at=CASE WHEN $3 OR attempt_count>=10 THEN NULL ELSE now()+interval '30 seconds' END,last_error_code=$2,updated_at=now()
            WHERE id=$1 AND status IN ('pending','retry_pending') RETURNING status`,[candidate.id,code,review]).catch(()=>{broken=true;return null;});
          const status=persisted?.rows.length===1?persisted.rows[0].status:null;
          log(status==='retry_pending'?'warn':'error','guest_access_extension_pending',
            {phase,outcome:status==='retry_pending'||status==='needs_review'?status:'unconfirmed',errorCode:code});
        } else {
          log('error','guest_access_extension_failed',{phase,outcome:'unconfirmed',errorCode:'DATABASE_STATE_UNCONFIRMED'});
        }
      } finally {
        if (locked) await client.query('SELECT pg_advisory_unlock($1::bigint)',[candidate.registration_id]).catch(()=>{broken=true;});
        client.release(broken);
      }
    }
  }
  if (options.once) {await processQueue();return async()=>{};}
  const tick=()=>{if (!stopped && !active) active=processQueue().catch(()=>logger.error({event:'guest_extension_queue_unavailable'},'Extension queue unavailable')).finally(()=>{active=undefined;});};
  if (options.pulse) {const unsubscribe=options.pulse.subscribe(tick);return async()=>{stopped=true;unsubscribe();await active;};}
  const timer=setInterval(tick,5000);timer.unref();tick();
  return async()=>{stopped=true;clearInterval(timer);await active;};
}
