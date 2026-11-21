import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeBatchSelection, summarizeBatch, type TargetOutcome } from './admin-prod-src-router-batch-state.js';
import { buildRouterCleanupBatchPlan, RouterCleanupBatchPlanConflict } from './admin-prod-src-router-cleanup-batch-plan.js';
import { loadRouterReferenceInventory } from './admin-prod-src-router-reference-inventory.js';

type Plan = ReturnType<typeof buildRouterCleanupBatchPlan>;
type Target = { kind: 'router'; username: string };
type Child = Parameters<typeof buildRouterCleanupBatchPlan>[0]['jobs'][number] & { claim_token: string | null; result_json: Record<string,unknown> | null; error_code: string | null };
type Metadata = { schemaVersion: 1; requestId: string; targets: Target[]; childIds: string[]; state: 'preview' | 'confirmed' | 'cancelled'; digest?: string; confirmationText?: string };
type Parent = { id: string; metadata_json: Metadata };
export class RouterCleanupBatchStoreConflict extends Error {}
function refuse(code: string): never { throw new RouterCleanupBatchStoreConflict(code); }
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const recordId = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v)<=9223372036854775807n;
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function checkActor(actor: string): void {
  if (typeof actor !== 'string' || !actor || actor.trim()!==actor || actor.length>256 || actor.startsWith('system:') || /[\x00-\x1f\x7f]/.test(actor)) refuse('CLEANUP_BATCH_ACTOR_INVALID');
}
function selection(value: unknown): Target[] {
  try { return normalizeBatchSelection('delete_router',value).map(t => t.kind==='router' ? t : refuse('CLEANUP_BATCH_SELECTION_INVALID')); }
  catch { return refuse('CLEANUP_BATCH_SELECTION_INVALID'); }
}
async function query(client: PoolClient,text: string,values: unknown[] = []) {
  return client.query({ text,values,query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
}
const states = new Set(['preview_pending','preview_running','awaiting_confirmation','execution_pending','executing','succeeded','failed','needs_review','cancelled','expired']);

// Internal capability only: no routes, poller, router transport or default execution.
// Before exposing routes, individual confirm/cancel routes must reject batch children.
export function createRouterCleanupBatchStore(options: { pool: Pick<Pool,'connect'>; executionEnabled?: boolean; now?: () => number }) {
  function now(): number { const value=(options.now??Date.now)(); if (!Number.isSafeInteger(value)||value<0) refuse('CLEANUP_BATCH_CLOCK_INVALID'); return value; }
  function enabled(): void { if (options.executionEnabled!==true) refuse('CLEANUP_BATCH_EXECUTOR_UNAVAILABLE'); }
  async function acquire(): Promise<PoolClient> {
    let expired=false, timer: ReturnType<typeof setTimeout> | undefined;
    const connection=options.pool.connect().then(client => { if (expired) { client.release(true); refuse('CLEANUP_BATCH_CONNECTION_TIMEOUT'); } return client; });
    try { return await Promise.race([connection,new Promise<PoolClient>((_resolve,reject) => { timer=setTimeout(() => { expired=true; reject(new RouterCleanupBatchStoreConflict('CLEANUP_BATCH_CONNECTION_TIMEOUT')); },5000); })]); }
    finally { if (timer!==undefined) clearTimeout(timer); }
  }
  async function transaction<T>(work: (client: PoolClient) => Promise<T>,readOnly=false): Promise<T> {
    const client=await acquire(); let discard=false;
    try {
      await query(client,readOnly?'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
      await query(client,"SET LOCAL lock_timeout='3s'"); await query(client,"SET LOCAL statement_timeout='12s'");
      await query(client,"SET LOCAL idle_in_transaction_session_timeout='15s'");
      const result=await work(client); await query(client,'COMMIT'); return result;
    } catch (error) { discard=true; await query(client,'ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(discard); }
  }
  async function parent(client: PoolClient,actor: string,lookup: { id?: string; requestId?: string },lock=false): Promise<Parent | null> {
    const result=await query(client,`SELECT id::text,metadata_json FROM public.admin_audit_log
      WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_cleanup_batch_preview' AND target_type='router_cleanup_batch'`+
      (lookup.id?' AND id=$2::bigint':" AND metadata_json->>'requestId'=$2")+' ORDER BY id DESC LIMIT 1'+(lock?' FOR UPDATE':''),[actor,lookup.id??lookup.requestId]);
    const row=result.rows[0] as Parent | undefined; if (!row) return null;
    const data=row.metadata_json;
    if (!recordId(row.id)||!data||data.schemaVersion!==1||!uuid(data.requestId)||data.requestId!==data.requestId.toLowerCase()||!['preview','confirmed','cancelled'].includes(data.state)) refuse('CLEANUP_BATCH_STORED_INVALID');
    const targets=selection(data.targets);
    if (JSON.stringify(targets)!==JSON.stringify(data.targets)||!Array.isArray(data.childIds)||data.childIds.length!==targets.length||!data.childIds.every(id => uuid(id)&&id===id.toLowerCase())||new Set(data.childIds).size!==data.childIds.length) refuse('CLEANUP_BATCH_STORED_INVALID');
    if (data.state==='confirmed'&&(!hex(data.digest)||typeof data.confirmationText!=='string')) refuse('CLEANUP_BATCH_STORED_INVALID');
    return row;
  }
  async function children(client: PoolClient,actor: string,data: Metadata,lock=false): Promise<Child[]> {
    const result=await query(client,`SELECT id,requested_by,target_username,status,claim_token,confirmed_digest,
      plan_json,plan_digest,plan_expires_at,result_json,error_code FROM public.router_cleanup_jobs
      WHERE requested_by=$1 AND id=ANY($2::uuid[]) ORDER BY id`+(lock?' FOR UPDATE':''),[actor,data.childIds]);
    if (result.rows.length!==data.childIds.length) refuse('CLEANUP_BATCH_STORED_INVALID');
    return data.childIds.map((id,index) => {
      const job=result.rows.find(row => row.id===id) as Child | undefined;
      if (!job||job.requested_by!==actor||job.target_username!==data.targets[index].username||!states.has(job.status)) refuse('CLEANUP_BATCH_STORED_INVALID');
      return job;
    });
  }
  async function locks(client: PoolClient,targets: Target[]): Promise<void> {
    const ids=[...new Set(targets.map(t => Number(t.username.split('-')[1])))].sort((a,b)=>a-b);
    for (const id of ids) if ((await query(client,'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',[id])).rows[0]?.locked!==true) refuse('CLEANUP_BATCH_OPERATION_IN_PROGRESS');
  }
  async function revalidate(client: PoolClient,plan: Plan,jobs: Child[]): Promise<void> {
    for (const item of plan.items) {
      const job=jobs.find(j=>j.id===item.jobId)!;
      const raw=job.plan_json as { createdAt: number };
      const registrationId=Number(item.username.split('-')[1]),deviceId=Number(item.username.split('-')[2]);
      const owner=(await query(client,`SELECT access_revoked_at,
        (access_revoked_at IS NOT NULL OR expires_at<=clock_timestamp() OR status::text IN ('expired','cancelled')) AS cleanup_allowed
        FROM public.registrations WHERE id=$1 FOR UPDATE`,[registrationId])).rows[0];
      const inventory=await loadRouterReferenceInventory(client),refs=inventory.references.filter(r=>r.username===item.username);
      if (refs.some(r=>r.registrationId!==registrationId||r.deviceId!==deviceId)||new Set(refs.map(r=>r.userId)).size>1||
          (!refs.length&&owner&&owner.cleanup_allowed!==true)||inventory.observations.some(o=>o.reference.registrationId===registrationId&&(o.inProgress||o.requiresReview))) refuse('CLEANUP_BATCH_IDENTITY_CONFLICT');
      const busy=await query(client,`SELECT EXISTS(
        SELECT 1 FROM public.guest_activation_operations WHERE registration_id=$1 AND status IN ('prepared','pending','running','retry_pending','cleanup_pending')
        UNION ALL SELECT 1 FROM public.guest_access_operations WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
        UNION ALL SELECT 1 FROM public.guest_access_reactivations WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
        UNION ALL SELECT 1 FROM public.guest_access_extensions WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
        UNION ALL SELECT 1 FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1::text
          AND action='router_maintenance_confirmed' AND metadata_json->>'state' IN ('execution_pending','executing','needs_review')) AS busy`,[registrationId]);
      if (busy.rows[0]?.busy!==false) refuse('CLEANUP_BATCH_OPERATION_IN_PROGRESS');
      const databaseDigest=createHash('sha256').update(JSON.stringify([owner??null,refs.map(r=>JSON.stringify([r.registrationId,r.deviceId,r.username,r.userId,r.expectedPresence])).sort()])).digest('hex');
      const workerDigest=createHash('sha256').update(JSON.stringify([2,plan.actor,item.username,registrationId,raw.createdAt,item.databaseDigest,
        ...(['users','sessions','cookies'] as const).map(kind=>item.preview[kind].map(e=>[e.id,e.username]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))])).digest('hex');
      if (databaseDigest!==item.databaseDigest||workerDigest!==item.digest||item.expiresAt>raw.createdAt+120000||job.claim_token!==null) refuse('CLEANUP_BATCH_PLAN_CHANGED');
    }
  }
  function view(row: Parent,jobs: Child[],actor: string) {
    const data=row.metadata_json; let plan: Plan | null=null,errorCode: string | null=null;
    if (data.state==='preview') {
      try { plan=buildRouterCleanupBatchPlan({ actor,requestId:data.requestId,targets:data.targets,jobs,now:now() }); }
      catch (error) { if (!(error instanceof RouterCleanupBatchPlanConflict)) throw error; errorCode=error.message; }
    }
    if (data.state==='confirmed') {
      const stamp=Math.min(...jobs.map(j=>new Date(j.plan_expires_at??'invalid').getTime()))-1;
      const original=buildRouterCleanupBatchPlan({ actor,requestId:data.requestId,targets:data.targets,
        jobs:jobs.map(j=>({...j,status:'awaiting_confirmation',confirmed_digest:null})),now:stamp });
      if (original.digest!==data.digest||original.confirmationText!==data.confirmationText||jobs.some(j=>j.confirmed_digest!==j.plan_digest)) refuse('CLEANUP_BATCH_STORED_INVALID');
    }
    const outcomes: Record<string,TargetOutcome>={ execution_pending:'pending',executing:'running',succeeded:'succeeded',failed:'failed',needs_review:'needs_review',expired:'failed',cancelled:'cancelled' };
    const summary=summarizeBatch('delete_router',data.targets,jobs.map(j=>({targetKey:'router:'+j.target_username,
      outcome:j.status==='succeeded'&&(j.result_json?.status!=='succeeded'||!Number.isSafeInteger(j.result_json?.removed))?'needs_review':outcomes[j.status]??'unknown'})));
    return { id:row.id,requestId:data.requestId,action:'delete_router' as const,targets:data.targets.map(t=>({...t})),
      confirmed:data.state==='confirmed',canConfirm:data.state==='preview'&&plan!==null,
      status:data.state==='cancelled'?'cancelled':data.state==='confirmed'?summary.status:plan?'awaiting_confirmation':jobs.some(j=>['failed','expired','needs_review','execution_pending','executing','succeeded','cancelled'].includes(j.status))?'needs_review':'preparing_preview',
      digest:plan?.digest??data.digest??null,confirmationText:plan?.confirmationText??data.confirmationText??null,
      expiresAt:plan?.expiresAt??null,errorCode,counts:summary.counts,
      jobs:jobs.map(j=>({id:j.id,username:j.target_username,status:j.status,errorCode:j.error_code,
        // Expose only this fixed preview diagnosis, never raw worker result metadata.
        // It explains a blocker but does not identify its owner or authorize recovery.
        failureReason:j.status==='failed'&&j.error_code==='PREVIEW_FAILED'&&j.result_json?.phase==='preview'&&
          j.result_json?.reason==='CLEANUP_OPERATION_IN_PROGRESS'?'CLEANUP_OPERATION_IN_PROGRESS':null,
        removed:Number.isSafeInteger(j.result_json?.removed)?j.result_json!.removed:null})),
      preview:plan?plan.items.map(i=>({username:i.username,jobId:i.jobId,expiresAt:i.expiresAt,entries:i.preview})):null };
  }
  async function save(client: PoolClient,row: Parent,data: Metadata): Promise<void> {
    const result=await query(client,"UPDATE public.admin_audit_log SET metadata_json=$2::jsonb WHERE id=$1::bigint AND action='router_cleanup_batch_preview' RETURNING id",[row.id,JSON.stringify(data)]);
    if (result.rows.length!==1) refuse('CLEANUP_BATCH_WRITE_UNCONFIRMED'); row.metadata_json=data;
  }
  return Object.freeze({
    async previewBatch(actor: string,input: { requestId: string; targets: unknown }) {
      checkActor(actor); enabled(); if (!uuid(input.requestId)) refuse('CLEANUP_BATCH_SELECTION_INVALID');
      const targets=selection(input.targets),requestId=input.requestId.toLowerCase();
      return transaction(async client=>{
        const serial=await query(client,"SELECT pg_try_advisory_xact_lock(hashtext('router-cleanup-batch'),hashtext($1)) AS locked",[actor+':'+requestId]);
        if (serial.rows[0]?.locked!==true) refuse('CLEANUP_BATCH_REQUEST_IN_PROGRESS');
        const old=await parent(client,actor,{requestId});
        if (old) { if (JSON.stringify(old.metadata_json.targets)!==JSON.stringify(targets)) refuse('CLEANUP_BATCH_REQUEST_REUSED'); return view(old,await children(client,actor,old.metadata_json),actor); }
        await locks(client,targets);
        const childIds=targets.map(()=>randomUUID());
        const inserted=await query(client,'INSERT INTO public.router_cleanup_jobs(id,requested_by,target_username) SELECT u.id,$2,u.username FROM unnest($1::uuid[],$3::text[]) AS u(id,username) RETURNING id',[childIds,actor,targets.map(t=>t.username)]);
        if (inserted.rows.length!==targets.length) refuse('CLEANUP_BATCH_WRITE_UNCONFIRMED');
        const data: Metadata={schemaVersion:1,requestId,targets,childIds,state:'preview'};
        const saved=await query(client,"INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,'router_cleanup_batch_preview','router_cleanup_batch',$2,'success',$3::jsonb) RETURNING id::text",[actor,requestId,JSON.stringify(data)]);
        if (!recordId(saved.rows[0]?.id)) refuse('CLEANUP_BATCH_WRITE_UNCONFIRMED');
        return view({id:saved.rows[0].id,metadata_json:data},await children(client,actor,data),actor);
      });
    },
    async getBatch(actor: string,lookup: { id?: string; requestId?: string }) {
      checkActor(actor);
      if ((lookup.id===undefined)===(lookup.requestId===undefined)||lookup.id!==undefined&&!recordId(lookup.id)||lookup.requestId!==undefined&&!uuid(lookup.requestId)) refuse('CLEANUP_BATCH_SELECTION_INVALID');
      const key=lookup.id?{id:lookup.id}:{requestId:lookup.requestId!.toLowerCase()};
      return transaction(async client=>{const row=await parent(client,actor,key); return row?view(row,await children(client,actor,row.metadata_json),actor):null;},true);
    },
    async confirmBatch(actor: string,input: { id: string; digest: string; confirmationText: string; confirmed: boolean }) {
      checkActor(actor); enabled();
      if (!recordId(input.id)||!hex(input.digest)||typeof input.confirmationText!=='string'||input.confirmationText.length>2000||input.confirmed!==true) refuse('CLEANUP_BATCH_CONFIRMATION_INVALID');
      return transaction(async client=>{
        const row=await parent(client,actor,{id:input.id},true); if (!row) refuse('CLEANUP_BATCH_NOT_FOUND');
        const data=row.metadata_json;
        if (data.state==='confirmed') {
          if (data.digest!==input.digest||data.confirmationText!==input.confirmationText) refuse('CLEANUP_BATCH_CONFIRMATION_INVALID');
          return view(row,await children(client,actor,data),actor);
        }
        if (data.state!=='preview') refuse('CLEANUP_BATCH_PREVIEW_NOT_READY');
        await locks(client,data.targets); const jobs=await children(client,actor,data,true);
        const plan=buildRouterCleanupBatchPlan({actor,requestId:data.requestId,targets:data.targets,jobs,now:now()});
        if (plan.digest!==input.digest||plan.confirmationText!==input.confirmationText) refuse('CLEANUP_BATCH_CONFIRMATION_INVALID');
        await revalidate(client,plan,jobs);
        const changed=await query(client,`UPDATE public.router_cleanup_jobs SET status='execution_pending',confirmed_digest=plan_digest,confirmed_at=clock_timestamp()
          WHERE requested_by=$1 AND id=ANY($2::uuid[]) AND status='awaiting_confirmation' AND confirmed_digest IS NULL AND claim_token IS NULL AND plan_expires_at>clock_timestamp() RETURNING id`,[actor,data.childIds]);
        if (changed.rows.length!==jobs.length) refuse('CLEANUP_BATCH_CONFIRMATION_UNCONFIRMED');
        await save(client,row,{...data,state:'confirmed',digest:plan.digest,confirmationText:plan.confirmationText});
        return view(row,await children(client,actor,row.metadata_json),actor);
      });
    },
    async cancelBatch(actor: string,input: { id: string; confirmed: boolean }) {
      checkActor(actor); if (!recordId(input.id)||input.confirmed!==true) refuse('CLEANUP_BATCH_CONFIRMATION_INVALID');
      return transaction(async client=>{
        const row=await parent(client,actor,{id:input.id},true); if (!row) refuse('CLEANUP_BATCH_NOT_FOUND');
        const data=row.metadata_json; if (data.state==='confirmed') refuse('CLEANUP_BATCH_ALREADY_CONFIRMED');
        await locks(client,data.targets); const jobs=await children(client,actor,data,true);
        if (data.state==='cancelled') return view(row,jobs,actor);
        if (jobs.some(j=>j.confirmed_digest!==null||j.claim_token!==null||!['preview_pending','awaiting_confirmation','failed','expired','cancelled'].includes(j.status))) refuse('CLEANUP_BATCH_CANCEL_NOT_SAFE');
        const active=jobs.filter(j=>['preview_pending','awaiting_confirmation'].includes(j.status));
        const changed=await query(client,`UPDATE public.router_cleanup_jobs SET status='cancelled',completed_at=clock_timestamp()
          WHERE requested_by=$1 AND id=ANY($2::uuid[]) AND status IN ('preview_pending','awaiting_confirmation') AND claim_token IS NULL AND confirmed_digest IS NULL RETURNING id`,[actor,active.map(j=>j.id)]);
        if (changed.rows.length!==active.length) refuse('CLEANUP_BATCH_WRITE_UNCONFIRMED');
        await save(client,row,{...data,state:'cancelled'}); return view(row,await children(client,actor,row.metadata_json),actor);
      });
    }
  });
}
