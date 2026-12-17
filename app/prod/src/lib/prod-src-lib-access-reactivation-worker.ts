import { randomBytes } from 'node:crypto';
import type { WorkerPulse } from "./prod-src-lib-worker-pulse.js";
import { pool } from '../db/prod-src-db-index.js';
import { config } from '../prod-src-config.js';
import { MikroTikClient } from './prod-src-lib-mikrotik-client.js';
import { encryptCredential, decryptCredential } from './prod-src-lib-credential-crypto.js';

type Account={id:string;username:string;profile:string};
export type ReactivationRouter={
  lookup(username:string):Promise<Account[]>;
  create(input:{username:string;password:string;profile:string;limitUptime:string;comment:string}):Promise<Account>;
};
type Logger={info(data:Record<string,unknown>,message:string):void;error(data:Record<string,unknown>,message:string):void;warn?(data:Record<string,unknown>,message:string):void;debug?(data:Record<string,unknown>,message:string):void};
// Router profile of holiday guests (same as on activation).
const HOLIDAY_PROFILE='holiday';
const stateSql=`SELECT a.*,r.status AS registration_status,r.access_revoked_at,r.holiday_requested_at,r.holiday_decision,
  r.access_revocation_operation_id AS current_revocation_id,o.operation_type AS cleanup_type,
  o.status AS cleanup_status,o.requested_by AS cleanup_actor,o.completed_at AS cleanup_completed_at,
  expiry.deadline AS current_deadline,
  COALESCE(r.expires_at,(SELECT MAX(h.ends_at) FROM public.hotspot_logins h
    WHERE h.registration_id=r.id)) AS original_deadline,
  (expiry.deadline<=clock_timestamp() AND expiry.deadline+interval '10 days'>clock_timestamp()) AS within_retention,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.active=true) AS has_active_access,
  (EXISTS(SELECT 1 FROM public.guest_access_extensions e WHERE e.registration_id=r.id AND e.status NOT IN ('succeeded','cancelled'))
    OR EXISTS(SELECT 1 FROM public.guest_access_reactivations x WHERE x.registration_id=r.id AND x.id<>a.id AND x.status NOT IN ('succeeded','cancelled'))
    OR EXISTS(SELECT 1 FROM public.guest_access_operations x WHERE x.registration_id=r.id AND
      (x.status NOT IN ('succeeded','cancelled') OR x.claim_token IS NOT NULL OR x.lease_until IS NOT NULL))
    OR EXISTS(SELECT 1 FROM public.admin_audit_log x WHERE x.target_type='registration' AND x.target_id=r.id::text
      AND x.action='router_maintenance_confirmed' AND x.metadata_json->>'state' IN ('execution_pending','executing','needs_review'))) AS has_blockers
  FROM public.guest_access_reactivations a JOIN public.registrations r ON r.id=a.registration_id
  LEFT JOIN public.guest_access_operations o ON o.id=r.access_revocation_operation_id AND o.registration_id=r.id
  LEFT JOIN LATERAL (SELECT GREATEST(r.expires_at,
    (SELECT MAX(h.ends_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id)) AS deadline) expiry ON true
  WHERE a.id=$1 AND (a.status='pending' OR (a.status='retry_pending' AND a.next_attempt_at<=now()))`;
function assertState(row:Record<string,any>):void {
  const resume=row.reactivation_mode==='resume_original';
  if (row.reactivation_mode!==undefined && !['renew_expired','resume_original','holiday_approval'].includes(row.reactivation_mode)) throw new Error('ACCESS_CHANGED');
  // Holiday approval of an expired access: like renew_expired, but only for an undecided 30-day request.
  if (row.reactivation_mode==='holiday_approval' && (row.holiday_requested_at==null || row.holiday_decision!=null ||
      row.duration_hours!==null)) throw new Error('ACCESS_CHANGED');
  if (row.registration_status!=='cancelled' || row.access_revoked_at==null ||
      row.current_revocation_id!==row.revocation_operation_id || row.cleanup_type!=='revoke_access' ||
      row.cleanup_status!=='succeeded' || row.cleanup_completed_at==null || row.has_active_access!==false ||
      row.has_blockers===true) throw new Error('ACCESS_CHANGED');
  const expiry=new Date(row.new_expires_at).getTime();
  if (!Number.isFinite(expiry) || expiry<=Date.now()) throw new Error('REACTIVATION_EXPIRED');
  if (resume) {
    if (typeof row.cleanup_actor!=='string' || !row.cleanup_actor.trim() || row.cleanup_actor.startsWith('system:') ||
        row.duration_hours!==null || row.original_deadline==null ||
        new Date(row.original_deadline).getTime()!==expiry || new Date(row.previous_expires_at).getTime()!==expiry)
      throw new Error('ACCESS_CHANGED');
  } else {
    if (row.cleanup_actor!=='system:expiry-cleanup') throw new Error('ACCESS_CHANGED');
    if (row.within_retention!==true) throw new Error('REACTIVATION_EXPIRED');
    if (new Date(row.current_deadline).getTime()!==new Date(row.previous_expires_at).getTime()) throw new Error('ACCESS_CHANGED');
  }
}
function targetDeadline(operation:Record<string,any>,target:Record<string,any>):Date {
  let expiry=new Date(operation.new_expires_at).getTime();
  if (operation.reactivation_mode==='resume_original') {
    const original=target.original_ends_at==null?NaN:new Date(target.original_ends_at).getTime();
    const stored=target.old_ends_at==null?NaN:new Date(target.old_ends_at).getTime();
    if (!Number.isFinite(original) || original!==stored) throw new Error('ACCESS_CHANGED');
    expiry=Math.min(expiry,original);
  }
  if (!Number.isFinite(expiry) || expiry<=Date.now()) throw new Error('REACTIVATION_EXPIRED');
  return new Date(expiry);
}
function assertAccount(account:Account,target:Record<string,any>):void {
  if (!account || !/^\*[a-fA-F0-9]+$/.test(account.id) || account.id==='*0' ||
      account.username!==target.mikrotik_username || account.profile!==target.profile ||
      target.mikrotik_user_id!==null && account.id!==target.mikrotik_user_id) throw new Error('ROUTER_IDENTITY_MISMATCH');
}

export async function startAccessReactivationWorker(logger:Logger,options:{once?:boolean;router?:ReactivationRouter;pulse?:WorkerPulse}={}) {
  const test=process.env.APP_ENV?.trim()==='test';
  if (options.router && (!test || options.once!==true)) throw new Error('TEST_TRANSPORT_REQUIRES_TEST_ONCE');
  if (test && !options.router) return async()=>{};
  await pool.query('SELECT id,status FROM public.guest_access_reactivations LIMIT 0');
  const router:ReactivationRouter=options.router??new MikroTikClient(config.mikrotik).guestActivationTransport();
  let stopped=false;
  let active:Promise<void>|undefined;
  async function processQueue() {
    const candidates=await pool.query(`SELECT id,registration_id FROM public.guest_access_reactivations
      WHERE status='pending' OR (status='retry_pending' AND next_attempt_at<=now()) ORDER BY requested_at,id LIMIT 10`);
    if (candidates.rows.length) options.pulse?.markBusy();
    for (const candidate of candidates.rows) {
      if (stopped) break;
      const client=await pool.connect();
      const startedAt=Date.now();
      let mode:'resume_original'|'renew_expired'|'holiday_approval'|'unknown'='unknown';
      let phase='validate';
      function log(level:'info'|'warn'|'error'|'debug',event:string,fields:Record<string,unknown>):void {
        try {logger[level]?.({component:'guest_reactivation',registrationId:candidate.registration_id,
          reactivationId:candidate.id,mode,event,...fields,durationMs:Date.now()-startedAt},'Guest reactivation event');}
        catch {/* Logging must not change execution or persistence. */}
      }
      let locked=false,broken=false;
      try {
        locked=(await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked',[candidate.registration_id])).rows[0].locked;
        if (!locked) continue;
        const operation=(await client.query(stateSql,[candidate.id])).rows[0];
        if (!operation) continue;
        mode=operation.reactivation_mode==='resume_original'?'resume_original':operation.reactivation_mode==='holiday_approval'?'holiday_approval':operation.reactivation_mode==='renew_expired'||operation.reactivation_mode===undefined?'renew_expired':'unknown';
        log('info','guest_access_reactivation_started',{phase,outcome:'started',attempt:operation.attempt_count+1});
        assertState(operation);
        await client.query('UPDATE public.guest_access_reactivations SET attempt_count=attempt_count+1,updated_at=now() WHERE id=$1',[candidate.id]);
        const unfinished=await client.query(`SELECT id FROM public.guest_activation_operations
          WHERE registration_id=$1 AND status NOT IN ('succeeded','cancelled') LIMIT 1`,[candidate.registration_id]);
        if (unfinished.rowCount) throw new Error('ACTIVATION_IN_PROGRESS');
        const selected=await client.query(`SELECT t.*,d.client_mac,d.status AS device_status,
          h.registration_id AS login_registration_id,h.device_id AS login_device_id,h.active AS login_active,
          h.mikrotik_username AS old_username,h.mikrotik_user_id AS old_user_id,h.profile AS old_profile,h.ends_at AS old_ends_at
          FROM public.guest_access_reactivation_targets t
          LEFT JOIN public.registration_devices d ON d.id=t.device_id AND d.registration_id=$2
          LEFT JOIN public.hotspot_logins h ON h.id=t.hotspot_login_id
          WHERE t.reactivation_id=$1 ORDER BY t.device_id`,[candidate.id,candidate.registration_id]);
        if (!selected.rowCount) throw new Error('ACCESS_CHANGED');
        if (config.access.maxDevicesPerAccess>0 && selected.rowCount>config.access.maxDevicesPerAccess) throw new Error('DEVICE_LIMIT_CHANGED');
        const targets=selected.rows;
        for (const target of targets) {
          targetDeadline(operation,target);
          if (target.device_status!=='cancelled' || target.login_registration_id!==candidate.registration_id ||
              target.login_device_id!==target.device_id || target.login_active!==false ||
              target.old_username!==target.previous_mikrotik_username || target.old_user_id!==target.previous_mikrotik_user_id ||
              target.old_profile!==target.profile && !(operation.reactivation_mode==='holiday_approval' && target.profile===HOLIDAY_PROFILE) ||
              typeof target.client_mac!=='string' ||
              !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(target.client_mac) ||
              target.mikrotik_username!==`guest-${candidate.registration_id}-${target.device_id}-${candidate.id.slice(0,8)}` ||
              !new RegExp(`^guest-${candidate.registration_id}-${target.device_id}-[a-f0-9]{8}$`).test(target.previous_mikrotik_username)) throw new Error('ACCESS_CHANGED');
        }
        phase='router_restore';
        log('debug','guest_access_reactivation_scope',{phase,devices:targets.length,durationHours:operation.duration_hours});
        const budgetEnd=Date.now()+60000;
        for (const target of targets) {
          if (Date.now()>=budgetEnd) throw new Error('ROUTER_UNAVAILABLE');
          targetDeadline(operation,target);
          if ((await router.lookup(target.previous_mikrotik_username)).length!==0) throw new Error('OLD_ROUTER_ACCESS_REMAINS');
          if (target.router_create_state==='outcome_unknown') throw new Error('ROUTER_CREATE_UNCERTAIN');
          const accounts=await router.lookup(target.mikrotik_username);
          if (!Array.isArray(accounts) || accounts.length>1) throw new Error('ROUTER_IDENTITY_MISMATCH');
          if (target.router_create_state==='confirmed') {
            if (accounts.length!==1) throw new Error('ROUTER_IDENTITY_MISMATCH');
            assertAccount(accounts[0]!,target);
            if (!target.password_ciphertext || !target.password_iv || !target.password_tag) throw new Error('CREDENTIALS_UNAVAILABLE');
            decryptCredential({ciphertext:target.password_ciphertext,iv:target.password_iv,tag:target.password_tag});
            continue;
          }
          if (target.router_create_state!=='not_started' || target.mikrotik_user_id!==null || accounts.length) throw new Error('ROUTER_OWNERSHIP_UNCONFIRMED');
          if (target.password_ciphertext===null && target.password_iv===null && target.password_tag===null) {
            const encrypted=encryptCredential(randomBytes(24).toString('base64url'));
            const saved=await client.query(`UPDATE public.guest_access_reactivation_targets
              SET password_ciphertext=$3,password_iv=$4,password_tag=$5
              WHERE reactivation_id=$1 AND device_id=$2 AND router_create_state='not_started'
                AND password_ciphertext IS NULL RETURNING password_ciphertext,password_iv,password_tag`,
              [candidate.id,target.device_id,encrypted.ciphertext,encrypted.iv,encrypted.tag]);
            if (saved.rowCount!==1) throw new Error('ACCESS_CHANGED');
            Object.assign(target,saved.rows[0]);
          }
          if (!target.password_ciphertext || !target.password_iv || !target.password_tag) throw new Error('CREDENTIALS_UNAVAILABLE');
          const password=decryptCredential({ciphertext:target.password_ciphertext,iv:target.password_iv,tag:target.password_tag});
          const remaining=Math.floor((targetDeadline(operation,target).getTime()-Date.now())/1000);
          if (remaining<1) throw new Error('REACTIVATION_EXPIRED');
          const marked=await client.query(`UPDATE public.guest_access_reactivation_targets SET router_create_state='outcome_unknown'
            WHERE reactivation_id=$1 AND device_id=$2 AND router_create_state='not_started' RETURNING device_id`,[candidate.id,target.device_id]);
          if (marked.rowCount!==1) throw new Error('ACCESS_CHANGED');
          let account:Account;
          try {account=await router.create({username:target.mikrotik_username,password,profile:target.profile,
            limitUptime:remaining+'s',comment:`guest-reactivation:${candidate.id}:${candidate.registration_id}:${target.device_id}`+
              ` | gp-expiry-v1=${targetDeadline(operation,target).toISOString()}`});}
          catch {throw new Error('ROUTER_CREATE_UNCERTAIN');}
          assertAccount(account,target);
          const recorded=await client.query(`UPDATE public.guest_access_reactivation_targets
            SET mikrotik_user_id=$3,router_create_state='confirmed',router_confirmed_at=now()
            WHERE reactivation_id=$1 AND device_id=$2 AND router_create_state='outcome_unknown' RETURNING device_id`,
            [candidate.id,target.device_id,account.id]);
          if (recorded.rowCount!==1) throw new Error('ACCESS_CHANGED');
          target.mikrotik_user_id=account.id;target.router_create_state='confirmed';
          const verified=await router.lookup(target.mikrotik_username);
          if (verified.length!==1) throw new Error('ROUTER_IDENTITY_MISMATCH');
          assertAccount(verified[0]!,target);
        }
        phase='database_commit';
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout='5s'");
        await client.query("SET LOCAL statement_timeout='15s'");
        const finalState=(await client.query(stateSql,[candidate.id])).rows[0];
        if (!finalState) throw new Error('ACCESS_CHANGED');
        assertState(finalState);
        for (const target of targets) {
          const login=await client.query(`UPDATE public.hotspot_logins SET mikrotik_username=$4,mikrotik_user_id=$5,
            password_ciphertext=$6,password_iv=$7,password_tag=$8,profile=$9,active=true,
            starts_at=CASE WHEN $14::boolean THEN starts_at ELSE $10::timestamptz END,ends_at=$11
            WHERE id=$1 AND registration_id=$2 AND device_id=$3 AND active=false
              AND mikrotik_username=$12 AND mikrotik_user_id IS NOT DISTINCT FROM $13
              AND (NOT $14::boolean OR ends_at=$15::timestamptz) RETURNING id`,
            [target.hotspot_login_id,candidate.registration_id,target.device_id,target.mikrotik_username,target.mikrotik_user_id,
             target.password_ciphertext,target.password_iv,target.password_tag,target.profile,operation.starts_at,targetDeadline(operation,target),
             target.previous_mikrotik_username,target.previous_mikrotik_user_id,
             operation.reactivation_mode==='resume_original',target.original_ends_at??null]);
          if (login.rowCount!==1) throw new Error('ACCESS_CHANGED');
          const device=await client.query(`UPDATE public.registration_devices SET status='active',verified_at=now(),
            activated_at=now(),updated_at=now() WHERE id=$1 AND registration_id=$2 AND status='cancelled' RETURNING id`,
            [target.device_id,candidate.registration_id]);
          if (device.rowCount!==1) throw new Error('ACCESS_CHANGED');
        }
        await client.query("DELETE FROM public.guest_activation_operations WHERE registration_id=$1 AND status IN ('succeeded','cancelled')",[candidate.registration_id]);
        await client.query(`UPDATE public.qr_pairing_sessions s SET status='claimed',updated_at=now()
          FROM public.qr_access_tokens q,public.registration_devices d
          WHERE s.claimed_registration_id=$1 AND s.status='cancelled' AND q.id=s.qr_access_token_id
            AND q.status='consumed' AND q.consumed_registration_id=$1 AND q.consumed_device_id=s.claimed_device_id
            AND d.id=s.claimed_device_id AND d.registration_id=$1 AND d.status='active' AND d.client_mac=s.claimed_client_mac`,[candidate.registration_id]);
        const restored=await client.query(`UPDATE public.registrations SET status='verified',expires_at=$3,
          access_revoked_at=NULL,access_revocation_operation_id=NULL,updated_at=now()
          WHERE id=$1 AND access_revocation_operation_id=$2 AND status='cancelled' RETURNING id`,
          [candidate.registration_id,operation.revocation_operation_id,operation.new_expires_at]);
        if (restored.rowCount!==1) throw new Error('ACCESS_CHANGED');
        if (operation.reactivation_mode==='holiday_approval') {
          const approved=await client.query(`UPDATE public.registrations SET is_holiday_guest=true,access_duration_hours=720,
            holiday_decision='approved',holiday_decided_at=now(),holiday_decided_by=$2,updated_at=now()
            WHERE id=$1 AND holiday_requested_at IS NOT NULL AND holiday_decision IS NULL RETURNING id`,
            [candidate.registration_id,operation.requested_by]);
          if (approved.rowCount!==1) throw new Error('ACCESS_CHANGED');
        }
        await client.query(`UPDATE public.guest_access_reactivations SET status='succeeded',completed_at=now(),
          last_error_code=NULL,next_attempt_at=NULL,updated_at=now() WHERE id=$1`,[candidate.id]);
        await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('system',$1,$4,'registration',$2,'success',$3::jsonb)`,
          [operation.requested_by,String(candidate.registration_id),JSON.stringify({reactivationId:candidate.id,
            durationHours:operation.duration_hours,startsAt:operation.starts_at,newExpiresAt:operation.new_expires_at,devices:targets.length,
            mode:operation.reactivation_mode}),
           operation.reactivation_mode==='holiday_approval'?'guest_holiday_approved':'guest_access_reactivated']);
        await client.query('COMMIT');
        log('info','guest_access_reactivated',{phase:'completed',outcome:'succeeded',
          action:mode==='resume_original'?'resume_access':'reactivate_access',deadlineExtended:mode!=='resume_original',
          devices:targets.length,durationHours:operation.duration_hours});
      } catch(error) {
        await client.query('ROLLBACK').catch(()=>{broken=true;});
        if (locked && !broken) {
          const reason=error instanceof Error?error.message:'';
          const permanent=['ACCESS_CHANGED','DEVICE_LIMIT_CHANGED','ROUTER_IDENTITY_MISMATCH','ROUTER_OWNERSHIP_UNCONFIRMED',
            'ROUTER_CREATE_UNCERTAIN','OLD_ROUTER_ACCESS_REMAINS','CREDENTIALS_UNAVAILABLE'];
          const cancelled=reason==='REACTIVATION_EXPIRED';
          const code=cancelled||permanent.includes(reason)?reason:'ROUTER_UNAVAILABLE';
          const persisted=await client.query(`UPDATE public.guest_access_reactivations
            SET status=CASE WHEN $3 THEN 'cancelled' WHEN $4 OR attempt_count>=10 THEN 'needs_review' ELSE 'retry_pending' END,
              next_attempt_at=CASE WHEN $3 OR $4 OR attempt_count>=10 THEN NULL ELSE now()+interval '30 seconds' END,
              last_error_code=$2,updated_at=now() WHERE id=$1 AND status IN ('pending','retry_pending') RETURNING status`,
              [candidate.id,code,cancelled,permanent.includes(reason)]).catch(()=>{broken=true;return null;});
          const status=persisted?.rows.length===1?persisted.rows[0].status:null;
          log(status==='retry_pending'||status==='cancelled'?'warn':'error','guest_access_reactivation_pending',
            {phase,outcome:['retry_pending','cancelled','needs_review'].includes(status)?status:'unconfirmed',errorCode:code});
        } else {
          log('error','guest_access_reactivation_failed',{phase,outcome:'unconfirmed',errorCode:'DATABASE_STATE_UNCONFIRMED'});
        }
      } finally {
        if (locked) await client.query('SELECT pg_advisory_unlock($1::bigint)',[candidate.registration_id]).catch(()=>{broken=true;});
        client.release(broken);
      }
    }
  }
  if (options.once) {await processQueue();return async()=>{};}
  const tick=()=>{if (!stopped&&!active) active=processQueue().catch(()=>logger.error({event:'guest_reactivation_queue_unavailable'},'Reactivation queue unavailable')).finally(()=>{active=undefined;});};
  if (options.pulse) {const unsubscribe=options.pulse.subscribe(tick);return async()=>{stopped=true;unsubscribe();await active;};}
  const timer=setInterval(tick,5000);timer.unref();tick();
  return async()=>{stopped=true;clearInterval(timer);await active;};
}
