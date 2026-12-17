import { authenticated } from "./admin-prod-src-actor.js";
import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool } from './admin-prod-src-db.js';
import { getRequestActor } from './admin-prod-src-actor.js';
import { extensionHours } from './admin-prod-src-access-extension.js';
import { t } from "./admin-prod-src-i18n.js";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const stateQuery=`SELECT r.id,r.status,r.access_revoked_at,r.access_revocation_operation_id,
  o.operation_type AS cleanup_type,o.status AS cleanup_status,o.requested_by AS cleanup_actor,
  o.completed_at AS cleanup_completed_at,expiry.deadline AS expires_at,clock_timestamp() AS checked_at,
  (expiry.deadline<=clock_timestamp() AND expiry.deadline+interval '10 days'>clock_timestamp()) AS within_retention,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id) AS has_prior_access,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.active=true) AS has_active_access
  FROM public.registrations r
  LEFT JOIN public.guest_access_operations o ON o.id=r.access_revocation_operation_id AND o.registration_id=r.id
  LEFT JOIN LATERAL (SELECT GREATEST(r.expires_at,
    (SELECT MAX(h.ends_at) FROM public.hotspot_logins h WHERE h.registration_id=r.id)) AS deadline) expiry ON true`;
function failure(message:string,statusCode=409):Error {return Object.assign(new Error(message),{statusCode});}
function validId(value:unknown):value is number {return typeof value==='number' && Number.isSafeInteger(value) && value>0 && value<=2147483647;}
function eligible(row:Record<string,unknown>):boolean {
  return row.status==='cancelled' && row.access_revoked_at!=null && row.within_retention===true &&
    row.cleanup_type==='revoke_access' && row.cleanup_status==='succeeded' &&
    row.cleanup_actor==='system:expiry-cleanup' && row.cleanup_completed_at!=null &&
    row.has_prior_access===true && row.has_active_access===false;
}
export async function requestAccessReactivation(input:{registrationId:number;actor:string;
  idempotencyKey:string;durationHours:number;expectedExpiresAt:string}) {
  if (!validId(input.registrationId) || !input.actor.trim() || input.actor.length>256 ||
      !uuid.test(input.idempotencyKey) || !(extensionHours as readonly number[]).includes(input.durationHours) ||
      !Number.isFinite(Date.parse(input.expectedExpiresAt))) throw failure(t("msg.invalid_reactivation_request"),400);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[input.registrationId]);
    const selected=await client.query(stateQuery+' WHERE r.id=$1 FOR UPDATE OF r',[input.registrationId]);
    const registration=selected.rows[0];
    if (!registration) throw failure(t("msg.registration_not_found"),404);
    const reused=await client.query(`SELECT id,registration_id,duration_hours,status,previous_expires_at,starts_at,new_expires_at
      FROM public.guest_access_reactivations WHERE requested_by=$1 AND idempotency_key=$2`,[input.actor,input.idempotencyKey]);
    if (reused.rowCount) {
      const previous=reused.rows[0];
      if (previous.registration_id!==input.registrationId || previous.duration_hours!==input.durationHours ||
          new Date(previous.previous_expires_at).getTime()!==Date.parse(input.expectedExpiresAt)) throw failure(t("msg.request_key_already_used_another_action"));
      await client.query('COMMIT');return previous;
    }
    if (!eligible(registration)) throw failure(t("msg.reactivation_requires_access_that_expired_automatically"));
    if (new Date(registration.expires_at).getTime()!==Date.parse(input.expectedExpiresAt)) throw failure(t("msg.expiry_date_has_changed_refresh_details"));
    const open=await client.query(`SELECT id FROM public.guest_access_reactivations WHERE registration_id=$1
      AND status IN ('pending','retry_pending','needs_review') UNION ALL
      SELECT id FROM public.guest_access_extensions WHERE registration_id=$1
      AND status IN ('pending','retry_pending','needs_review')`,[input.registrationId]);
    if (open.rowCount) throw failure(t("msg.access_action_already_pending_guest"));
    const activating=await client.query(`SELECT id FROM public.guest_activation_operations
      WHERE registration_id=$1 AND status NOT IN ('succeeded','cancelled') LIMIT 1`,[input.registrationId]);
    if (activating.rowCount) throw failure(t("msg.earlier_device_activation_needs_checked_first"));
    const targets=await client.query(`SELECT DISTINCT ON (h.device_id) h.id,h.device_id,h.mikrotik_username,
      h.mikrotik_user_id,h.profile,d.client_mac FROM public.hotspot_logins h
      JOIN public.registration_devices d ON d.id=h.device_id AND d.registration_id=h.registration_id
      WHERE h.registration_id=$1 AND h.active=false AND d.status='cancelled' ORDER BY h.device_id,h.id DESC`,[input.registrationId]);
    if (!targets.rowCount) throw failure(t("msg.no_previously_activated_devices_available_restoring"));
    for (const target of targets.rows) {
      if (!validId(target.device_id) || !new RegExp(`^guest-${input.registrationId}-${target.device_id}-[a-f0-9]{8}$`).test(target.mikrotik_username) ||
          typeof target.profile!=='string' || !target.profile.trim() || target.profile.length>128 ||
          typeof target.client_mac!=='string' || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(target.client_mac) ||
          target.mikrotik_user_id!==null && (typeof target.mikrotik_user_id!=='string' || !/^\*[a-fA-F0-9]+$/.test(target.mikrotik_user_id) || target.mikrotik_user_id==='*0')) throw failure(t("msg.earlier_device_router_assignment_must_checked"));
    }
    const id=randomUUID();
    const operation=await client.query(`INSERT INTO public.guest_access_reactivations
      (id,registration_id,revocation_operation_id,requested_by,idempotency_key,duration_hours,previous_expires_at,starts_at,new_expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$8::timestamptz+$6::int*interval '1 hour')
      RETURNING id,registration_id,duration_hours,status,previous_expires_at,starts_at,new_expires_at`,
      [id,input.registrationId,registration.access_revocation_operation_id,input.actor,input.idempotencyKey,
       input.durationHours,registration.expires_at,registration.checked_at]);
    for (const target of targets.rows) {
      const username=`guest-${input.registrationId}-${target.device_id}-${id.slice(0,8)}`;
      await client.query(`INSERT INTO public.guest_access_reactivation_targets
        (reactivation_id,device_id,hotspot_login_id,previous_mikrotik_username,previous_mikrotik_user_id,mikrotik_username,profile)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,target.device_id,target.id,target.mikrotik_username,target.mikrotik_user_id,username,target.profile]);
    }
    await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
      VALUES('authentik_user',$1,'guest_access_reactivation_requested','registration',$2,'success',$3::jsonb)`,
      [input.actor,String(input.registrationId),JSON.stringify({reactivationId:id,durationHours:input.durationHours,startsAt:operation.rows[0].starts_at,newExpiresAt:operation.rows[0].new_expires_at})]);
    await client.query('COMMIT');return operation.rows[0];
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    if ((error as {code?:string}).code==='23505') throw failure(t("msg.concurrent_access_action_already_exists_refresh"));
    throw error;
  } finally {client.release();}
}

export function registerAccessReactivationRoutes(app:FastifyInstance):void {
  registerAccessResumeRoutes(app);
  app.get<{Params:{registrationId:string}}>('/api/registrations/:registrationId/access-reactivation',async(request,reply)=>{
    const id=Number(request.params.registrationId);
    if (!/^[1-9][0-9]*$/.test(request.params.registrationId) || !validId(id)) return reply.code(400).send({error:t("msg.invalid_registration")});
    const selected=await pool.query(stateQuery+' WHERE r.id=$1',[id]);
    const row=selected.rows[0];
    if (!row) return reply.code(404).send({error:t("msg.registration_not_found")});
    const operations=await pool.query(`SELECT id,status,duration_hours,previous_expires_at,starts_at,new_expires_at,last_error_code
      FROM public.guest_access_reactivations WHERE registration_id=$1 ORDER BY requested_at DESC,id DESC LIMIT 1`,[id]);
    const operation=operations.rows[0]??null;
    const open=operation && ['pending','retry_pending','needs_review'].includes(operation.status);
    return {registration_id:id,expires_at:row.expires_at,within_retention:row.within_retention,can_reactivate:eligible(row)&&!open,operation};
  });
  app.post<{Params:{registrationId:string};Body:{confirmed?:unknown;durationHours?:unknown;expectedExpiresAt?:unknown;idempotencyKey?:unknown}}>(
    '/api/registrations/:registrationId/access-reactivation',{config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
      const actor=getRequestActor(request.headers),origin=process.env.ADMIN_PUBLIC_ORIGIN?.trim();
      if (!actor.subject || actor.subject.length>256 || !isSameOriginAdminAction(request.headers,origin,'reactivate-access')) return reply.code(403).send({error:t("msg.authenticated_same_origin_admin_action_required")});
      const id=Number(request.params.registrationId),body=request.body;
      if (!/^[1-9][0-9]*$/.test(request.params.registrationId) || !validId(id) || body?.confirmed!==true ||
          typeof body.durationHours!=='number' || typeof body.expectedExpiresAt!=='string' || typeof body.idempotencyKey!=='string') return reply.code(400).send({error:t("msg.confirmation_duration_previous_expiry_date_request")});
      try {
        const result=await requestAccessReactivation({registrationId:id,actor:actor.subject,durationHours:body.durationHours,expectedExpiresAt:body.expectedExpiresAt,idempotencyKey:body.idempotencyKey});
        return reply.code(result.status==='succeeded'?200:202).send(result);
      } catch(error) {
        const status=(error as {statusCode?:number}).statusCode;
        if (status===400 || status===404 || status===409) return reply.code(status).send({error:(error as Error).message});
        throw error;
      }
    });
}

function resumeEligible(row:Record<string,unknown>):boolean {
  return row.status==='cancelled' && row.access_revoked_at!=null &&
    row.cleanup_type==='revoke_access' && row.cleanup_status==='succeeded' &&
    typeof row.cleanup_actor==='string' && !!row.cleanup_actor.trim() &&
    !row.cleanup_actor.startsWith('system:') && row.cleanup_completed_at!=null &&
    row.original_unexpired===true && row.has_prior_access===true &&
    row.has_active_access===false && row.has_blockers===false;
}
// A registration deadline is an explicit cap. If absent, use only an already
// persisted device deadline; never grant a fresh duration from the current time.
const resumeDeadlineSql=`COALESCE(r.expires_at,(SELECT MAX(h.ends_at)
  FROM public.hotspot_logins h WHERE h.registration_id=r.id))`;
const resumeStateQuery=`SELECT r.id,r.status,${resumeDeadlineSql} AS expires_at,r.access_revoked_at,r.access_revocation_operation_id,
  o.operation_type AS cleanup_type,o.status AS cleanup_status,o.requested_by AS cleanup_actor,
  o.completed_at AS cleanup_completed_at,clock_timestamp() AS checked_at,
  (${resumeDeadlineSql}>clock_timestamp()) AS original_unexpired,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id) AS has_prior_access,
  EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id AND h.active=true) AS has_active_access,
  (EXISTS(SELECT 1 FROM public.guest_access_reactivations a WHERE a.registration_id=r.id AND a.status NOT IN ('succeeded','cancelled'))
    OR EXISTS(SELECT 1 FROM public.guest_access_extensions e WHERE e.registration_id=r.id AND e.status NOT IN ('succeeded','cancelled'))
    OR EXISTS(SELECT 1 FROM public.guest_activation_operations a WHERE a.registration_id=r.id AND a.status NOT IN ('succeeded','cancelled'))
    OR EXISTS(SELECT 1 FROM public.guest_access_operations a WHERE a.registration_id=r.id AND
      (a.status NOT IN ('succeeded','cancelled') OR a.claim_token IS NOT NULL OR a.lease_until IS NOT NULL))
    OR EXISTS(SELECT 1 FROM public.admin_audit_log a WHERE a.target_type='registration' AND a.target_id=r.id::text
      AND a.action='router_maintenance_confirmed' AND a.metadata_json->>'state' IN ('execution_pending','executing','needs_review')))
    AS has_blockers
  FROM public.registrations r LEFT JOIN public.guest_access_operations o
    ON o.id=r.access_revocation_operation_id AND o.registration_id=r.id`;

export async function requestAccessResume(input:{registrationId:number;actor:string;idempotencyKey:string;expectedExpiresAt:string}) {
  if (!validId(input.registrationId) || !input.actor.trim() || input.actor.length>256 ||
      !uuid.test(input.idempotencyKey) || !Number.isFinite(Date.parse(input.expectedExpiresAt)))
    throw failure(t("msg.invalid_unlock_request"),400);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[input.registrationId]);
    const selected=await client.query(resumeStateQuery+' WHERE r.id=$1 FOR UPDATE OF r',[input.registrationId]);
    const row=selected.rows[0];
    if (!row) throw failure(t("msg.registration_not_found"),404);
    const reused=await client.query(`SELECT id,registration_id,reactivation_mode,status,previous_expires_at,starts_at,new_expires_at
      FROM public.guest_access_reactivations WHERE requested_by=$1 AND idempotency_key=$2`,[input.actor,input.idempotencyKey]);
    if (reused.rowCount) {
      const prior=reused.rows[0];
      if (prior.registration_id!==input.registrationId || prior.reactivation_mode!=='resume_original' ||
          new Date(prior.previous_expires_at).getTime()!==Date.parse(input.expectedExpiresAt))
        throw failure(t("msg.request_key_already_used_another_action"));
      await client.query('COMMIT');return prior;
    }
    if (!resumeEligible(row)) throw failure(t("msg.unlocking_requires_completed_manual_lock_remaining"));
    if (new Date(row.expires_at).getTime()!==Date.parse(input.expectedExpiresAt))
      throw failure(t("msg.expiry_date_has_changed_refresh_details"));
    const targets=await client.query(`SELECT DISTINCT ON (h.device_id) h.id,h.device_id,h.mikrotik_username,
      h.mikrotik_user_id,h.profile,h.ends_at,d.client_mac FROM public.hotspot_logins h
      JOIN public.registration_devices d ON d.id=h.device_id AND d.registration_id=h.registration_id
      WHERE h.registration_id=$1 AND h.active=false AND d.status='cancelled'
      ORDER BY h.device_id,h.id DESC`,[input.registrationId]);
    if (!targets.rowCount) throw failure(t("msg.no_previously_activated_devices_available_restoring"));
    for (const target of targets.rows) {
      if (!validId(target.device_id) || typeof target.mikrotik_username!=='string' ||
          !new RegExp(`^guest-${input.registrationId}-${target.device_id}-[a-f0-9]{8}$`).test(target.mikrotik_username) ||
          typeof target.profile!=='string' || !target.profile.trim() || target.profile.length>128 ||
          /[\x00-\x1f\x7f]/.test(target.profile) ||
          typeof target.client_mac!=='string' || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(target.client_mac) ||
          target.mikrotik_user_id!==null && (typeof target.mikrotik_user_id!=='string' || !/^\*[a-fA-F0-9]+$/.test(target.mikrotik_user_id) || /^\*0+$/.test(target.mikrotik_user_id)))
        throw failure(t("msg.earlier_device_router_assignment_must_checked"));
      if (target.ends_at==null || !Number.isFinite(new Date(target.ends_at).getTime()) ||
          new Date(target.ends_at).getTime()<=new Date(row.checked_at).getTime())
        throw failure(t("msg.at_least_one_device_access_has"));
    }
    const id=randomUUID();
    const operation=await client.query(`INSERT INTO public.guest_access_reactivations
      (id,registration_id,revocation_operation_id,requested_by,idempotency_key,reactivation_mode,duration_hours,
       previous_expires_at,starts_at,new_expires_at)
      VALUES($1,$2,$3,$4,$5,'resume_original',NULL,$6::timestamptz,$7::timestamptz,$6::timestamptz)
      RETURNING id,registration_id,reactivation_mode,status,previous_expires_at,starts_at,new_expires_at`,
      [id,input.registrationId,row.access_revocation_operation_id,input.actor,input.idempotencyKey,row.expires_at,row.checked_at]);
    for (const target of targets.rows) {
      await client.query(`INSERT INTO public.guest_access_reactivation_targets
        (reactivation_id,device_id,hotspot_login_id,previous_mikrotik_username,previous_mikrotik_user_id,mikrotik_username,profile,original_ends_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,target.device_id,target.id,target.mikrotik_username,target.mikrotik_user_id,
        `guest-${input.registrationId}-${target.device_id}-${id.slice(0,8)}`,target.profile,target.ends_at]);
    }
    await client.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
      VALUES('authentik_user',$1,'guest_access_resume_requested','registration',$2,'success',$3::jsonb)`,
      [input.actor,String(input.registrationId),JSON.stringify({reactivationId:id,deadlineExtended:false,
        originalExpiresAt:row.expires_at,devices:targets.rowCount})]);
    await client.query('COMMIT');return operation.rows[0];
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    if ((error as {code?:string}).code==='23505') throw failure(t("msg.concurrent_access_action_already_exists_refresh"));
    throw error;
  } finally {client.release();}
}

function registerAccessResumeRoutes(app:FastifyInstance):void {
  app.get<{Params:{registrationId:string}}>('/api/registrations/:registrationId/access-resume',async(request,reply)=>{
    const id=Number(request.params.registrationId);
    if (!/^[1-9][0-9]*$/.test(request.params.registrationId) || !validId(id)) return reply.code(400).send({error:t("msg.invalid_registration")});
    const row=(await pool.query(resumeStateQuery+' WHERE r.id=$1',[id])).rows[0];
    if (!row) return reply.code(404).send({error:t("msg.registration_not_found")});
    const operation=(await pool.query(`SELECT id,status,reactivation_mode,previous_expires_at,new_expires_at,last_error_code
      FROM public.guest_access_reactivations WHERE registration_id=$1 AND reactivation_mode='resume_original'
      ORDER BY requested_at DESC,id DESC LIMIT 1`,[id])).rows[0]??null;
    const checks={
      registration_cancelled:row.status==='cancelled',
      revocation_present:row.access_revoked_at!=null,
      manual_revocation:typeof row.cleanup_actor==='string'&&!!row.cleanup_actor.trim()&&!row.cleanup_actor.startsWith('system:'),
      revocation_not_deletion:row.cleanup_type==='revoke_access',
      cleanup_succeeded:row.cleanup_status==='succeeded',
      cleanup_completion_present:row.cleanup_completed_at!=null,
      original_deadline_unexpired:row.original_unexpired===true,
      prior_access_present:row.has_prior_access===true,
      no_active_access:row.has_active_access===false,
      no_open_operations:row.has_blockers===false
    };
    const blockingReasons=Object.entries(checks).filter(([,ok])=>!ok).map(([key])=>key);
    try {request.log.debug({event:'admin_access_resume_eligibility',component:'admin_access',
      requestId:request.id,registrationId:id,checks,blockingReasons,
      phase:'eligibility',outcome:resumeEligible(row)?'eligible':'blocked'},'Access resume eligibility');}
    catch {/* Diagnostics must not affect authorization or the response. */}
    return {registration_id:id,expires_at:row.expires_at,can_resume:resumeEligible(row),blockingReasons,operation};
  });
  app.post<{Params:{registrationId:string};Body:{confirmed?:unknown;expectedExpiresAt?:unknown;idempotencyKey?:unknown}}>(
    '/api/registrations/:registrationId/access-resume',{bodyLimit:2048,config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
      const actor=getRequestActor(request.headers),origin=process.env.ADMIN_PUBLIC_ORIGIN?.trim();
      if (!authenticated(actor) || !actor.subject || actor.subject.length>256 ||
          !isSameOriginAdminAction(request.headers,origin,'resume-access'))
        return reply.code(403).send({error:t("msg.authenticated_same_origin_admin_action_required")});
      const id=Number(request.params.registrationId),body=request.body;
      if (!/^[1-9][0-9]*$/.test(request.params.registrationId) || !validId(id) || !body || typeof body!=='object' ||
          Array.isArray(body) || Object.keys(body).some(key=>!['confirmed','expectedExpiresAt','idempotencyKey'].includes(key)) ||
          body.confirmed!==true || typeof body.expectedExpiresAt!=='string' || typeof body.idempotencyKey!=='string')
        return reply.code(400).send({error:t("msg.confirmation_original_expiry_date_request_key")});
      try {
        const result=await requestAccessResume({registrationId:id,actor:actor.subject,
          expectedExpiresAt:body.expectedExpiresAt,idempotencyKey:body.idempotencyKey});
        return reply.code(result.status==='succeeded'?200:202).send(result);
      } catch(error) {
        const status=(error as {statusCode?:number}).statusCode;
        if (status===400 || status===404 || status===409) return reply.code(status).send({error:(error as Error).message});
        throw error;
      }
    });
}
