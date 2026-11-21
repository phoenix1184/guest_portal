import { isSameOriginAdminAction } from "./admin-prod-src-same-origin-action.js";
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool } from './admin-prod-src-db.js';
import { getRequestActor } from './admin-prod-src-actor.js';
import { t } from "./admin-prod-src-i18n.js";

export const extensionHours = [24,120,240,360,480,600,720] as const;
const deadlineSql = `GREATEST(r.expires_at,(SELECT MAX(h.ends_at)
  FROM public.hotspot_logins h WHERE h.registration_id=r.id))`;
function failure(message: string, statusCode=409): Error {
  return Object.assign(new Error(message),{statusCode});
}
function parseId(value: string): number | null {
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const id=Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

export async function requestAccessExtension(input: {
  registrationId: number; actor: string; idempotencyKey: string;
  durationHours: number; expectedExpiresAt: string;
}) {
  if (!(extensionHours as readonly number[]).includes(input.durationHours) ||
      !Number.isFinite(Date.parse(input.expectedExpiresAt))) {
    throw failure(t("msg.invalid_extension_duration_expiry_time"),400);
  }
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[input.registrationId]);
    const registrations=await client.query(`SELECT r.id,r.status,r.access_revoked_at,
      ${deadlineSql} AS deadline FROM public.registrations r WHERE r.id=$1 FOR UPDATE OF r`,
      [input.registrationId]);
    const registration=registrations.rows[0];
    if (!registration) throw failure(t("msg.registration_not_found"),404);
    const reused=await client.query(`SELECT id,registration_id,duration_hours,status,
      previous_expires_at,new_expires_at FROM public.guest_access_extensions
      WHERE requested_by=$1 AND idempotency_key=$2`,[input.actor,input.idempotencyKey]);
    if (reused.rowCount) {
      const previous=reused.rows[0];
      if (previous.registration_id!==input.registrationId || previous.duration_hours!==input.durationHours ||
          new Date(previous.previous_expires_at).getTime()!==Date.parse(input.expectedExpiresAt)) {
        throw failure(t("msg.request_key_already_used_another_action"));
      }
      await client.query('COMMIT');
      return previous;
    }
    if (registration.status!=='verified' || registration.access_revoked_at!==null ||
        !registration.deadline || new Date(registration.deadline).getTime()<=Date.now()) {
      throw failure(t("msg.only_still_valid_non_revoked_wi"));
    }
    if (new Date(registration.deadline).getTime()!==Date.parse(input.expectedExpiresAt)) {
      throw failure(t("msg.expiry_date_has_changed_refresh_details"));
    }
    const open=await client.query(`SELECT id FROM public.guest_access_extensions
      WHERE registration_id=$1 AND status IN ('pending','retry_pending','needs_review')`,
      [input.registrationId]);
    if (open.rowCount) throw failure(t("msg.extension_already_pending_access"));
    const activating=await client.query(`SELECT id FROM public.guest_activation_operations
      WHERE registration_id=$1 AND status NOT IN ('succeeded','cancelled') LIMIT 1`,
      [input.registrationId]);
    if (activating.rowCount) throw failure(t("msg.device_activation_still_pending_try_again"));
    const logins=await client.query(`SELECT id,device_id,mikrotik_username,mikrotik_user_id,ends_at
      FROM public.hotspot_logins WHERE registration_id=$1 AND active=true AND ends_at>clock_timestamp()
      ORDER BY id FOR UPDATE`,[input.registrationId]);
    if (!logins.rowCount) throw failure(t("msg.no_valid_device_access_available"));
    for (const login of logins.rows) {
      if (!Number.isSafeInteger(login.device_id) || login.device_id<1 ||
          typeof login.mikrotik_user_id!=='string' ||
          !/^\*[a-fA-F0-9]+$/.test(login.mikrotik_user_id) || login.mikrotik_user_id==='*0' ||
          typeof login.mikrotik_username!=='string' ||
          !new RegExp(`^guest-${input.registrationId}-${login.device_id}-[a-f0-9]{8}$`).test(login.mikrotik_username)) {
        throw failure(t("msg.router_assignment_device_must_checked_first"));
      }
    }
    const id=randomUUID();
    const operation=await client.query(`INSERT INTO public.guest_access_extensions
      (id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at)
      VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz+$5::int*interval '1 hour')
      RETURNING id,registration_id,duration_hours,status,previous_expires_at,new_expires_at`,
      [id,input.registrationId,input.actor,input.idempotencyKey,input.durationHours,registration.deadline]);
    for (const login of logins.rows) {
      await client.query(`INSERT INTO public.guest_access_extension_targets
        (extension_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id,previous_ends_at,new_ends_at)
        VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz+$7::int*interval '1 hour')`,
        [id,login.id,login.device_id,login.mikrotik_username,login.mikrotik_user_id,login.ends_at,input.durationHours]);
    }
    await client.query(`INSERT INTO public.admin_audit_log
      (actor_type,actor_id,action,target_type,target_id,result,metadata_json)
      VALUES('authentik_user',$1,'guest_access_extension_requested','registration',$2,'success',$3::jsonb)`,
      [input.actor,String(input.registrationId),JSON.stringify({extensionId:id,durationHours:input.durationHours})]);
    await client.query('COMMIT');
    return operation.rows[0];
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  } finally { client.release(); }
}

export function registerAccessExtensionRoutes(app: FastifyInstance): void {
  app.get<{Params:{registrationId:string}}>('/api/registrations/:registrationId/access-extension',
    async(request,reply)=>{
      const id=parseId(request.params.registrationId);
      if (!id) return reply.code(400).send({error:t("msg.invalid_registration")});
      const state=await pool.query(`SELECT r.id,r.status,r.access_revoked_at,${deadlineSql} AS expires_at,
        EXISTS(SELECT 1 FROM public.hotspot_logins h WHERE h.registration_id=r.id
          AND h.active=true AND h.ends_at>clock_timestamp()) AS has_active_access,
        (SELECT row_to_json(o) FROM (SELECT e.id,e.status,e.duration_hours,e.previous_expires_at,
          e.new_expires_at,e.last_error_code FROM public.guest_access_extensions e
          WHERE e.registration_id=r.id ORDER BY e.requested_at DESC,e.id DESC LIMIT 1) o) AS operation
        FROM public.registrations r WHERE r.id=$1`,[id]);
      if (!state.rowCount) return reply.code(404).send({error:t("msg.registration_not_found")});
      return state.rows[0];
    });
  app.post<{Params:{registrationId:string};Body:{confirmed?:unknown;durationHours?:unknown;
    expectedExpiresAt?:unknown;idempotencyKey?:unknown}}>(
    '/api/registrations/:registrationId/access-extension',
    {config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
      const id=parseId(request.params.registrationId);
      const actor=getRequestActor(request.headers);
      if (!actor.subject || actor.subject.length>256) return reply.code(403).send({error:t("msg.authenticated_administration_required")});
      if (!isSameOriginAdminAction(request.headers,process.env.ADMIN_PUBLIC_ORIGIN?.trim(),'extend-access')) {
        return reply.code(403).send({error:t("msg.invalid_origin_admin_action")});
      }
      const body=request.body;
      if (!id || body?.confirmed!==true || typeof body.durationHours!=='number' ||
          typeof body.expectedExpiresAt!=='string' || typeof body.idempotencyKey!=='string' ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.idempotencyKey)) {
        return reply.code(400).send({error:t("msg.confirmation_duration_expiry_date_valid_request")});
      }
      try {
        const operation=await requestAccessExtension({registrationId:id,actor:actor.subject,
          idempotencyKey:body.idempotencyKey,durationHours:body.durationHours,expectedExpiresAt:body.expectedExpiresAt});
        return reply.code(operation.status==='succeeded'?200:202).send(operation);
      } catch(error) {
        const statusCode=(error as {statusCode?:number}).statusCode;
        if (statusCode===400 || statusCode===404 || statusCode===409) {
          return reply.code(statusCode).send({error:(error as Error).message});
        }
        throw error;
      }
    });
}
