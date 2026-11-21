import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { normalizeBatchSelection } from './admin-prod-src-router-batch-state.js';
import { buildMaintenancePlan, assertMaintenancePlanCurrent, type MaintenanceAction, type MaintenancePlan } from './admin-prod-src-router-maintenance-plan.js';
import { loadMaintenanceDatabaseState, loadMaintenanceRouterEvidence } from './admin-prod-src-router-maintenance-state.js';

type State = 'awaiting_confirmation' | 'execution_pending' | 'executing' | 'succeeded' | 'needs_review' | 'expired' | 'cancelled';
type Metadata = { schemaVersion: 1; requestId: string; state: State; plan: MaintenancePlan; confirmedAt?: number; completedAt?: number };
type RecordRow = { id: string; actor_id: string; target_id: string; action: string; metadata_json: Metadata };
const states = new Set<State>(['awaiting_confirmation','execution_pending','executing','succeeded','needs_review','expired','cancelled']);
const actions = new Set<MaintenanceAction>(['adopt_router','restore_router','delete_database']);
export class MaintenanceStoreConflict extends Error {}
function refuse(code: string): never { throw new MaintenanceStoreConflict(code); }
function validRegistration(value: number): boolean { return Number.isSafeInteger(value) && value > 0 && value <= 2147483647; }
function validRecordId(value: string): boolean {
  return typeof value === 'string' && value.trim() === value && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
function validRequestId(value: string): boolean { return typeof value === 'string' && value.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value); }
function checkActor(actor: string): void {
  if (typeof actor !== 'string' || !actor || actor.trim() !== actor || actor.length > 256 || actor.startsWith('system:') ||
      Array.from(actor).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) refuse('MAINTENANCE_ACTOR_INVALID');
}
async function query(client: PoolClient, text: string, values: unknown[] = []) {
  return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
}
function validateRow(value: unknown, actor: string): RecordRow {
  if (!value || typeof value !== 'object') refuse('MAINTENANCE_STORED_JOB_INVALID');
  const row = value as RecordRow, data = row.metadata_json, plan = data?.plan;
  if (!validRecordId(row.id) || row.actor_id !== actor || !data || data.schemaVersion !== 1 || !validRequestId(data.requestId) ||
      !states.has(data.state) || !plan || plan.version !== 1 || plan.actor !== actor || !actions.has(plan.action) ||
      !validRegistration(plan.registrationId) || row.target_id !== String(plan.registrationId) ||
      !/^[a-f0-9]{64}$/.test(plan.digest) || !Number.isSafeInteger(plan.createdAt) || !Number.isSafeInteger(plan.expiresAt) ||
      !Array.isArray(plan.deviceIds) || plan.deviceIds.length > 1000 || !plan.deviceIds.every(validRegistration) ||
      !Array.isArray(plan.effects) || plan.effects.length > 1000 || typeof plan.confirmationText !== 'string' || plan.confirmationText.length > 2000 ||
      !['router_maintenance_preview','router_maintenance_confirmed'].includes(row.action)) refuse('MAINTENANCE_STORED_JOB_INVALID');
  if (row.action === 'router_maintenance_preview' && !['awaiting_confirmation','cancelled','expired'].includes(data.state) ||
      row.action === 'router_maintenance_confirmed' && data.state === 'awaiting_confirmation') refuse('MAINTENANCE_STORED_JOB_INVALID');
  return row;
}
function publicJob(row: RecordRow, now: number) {
  const data = row.metadata_json, plan = data.plan;
  const state = data.state === 'awaiting_confirmation' && plan.expiresAt <= now ? 'expired' : data.state;
  const effects = plan.effects.map(effect => {
    if (!effect || !validRegistration(effect.deviceId) || typeof effect.username !== 'string' || effect.username.length > 160 ||
        !['update_database_reference','create_router_account'].includes(effect.effect)) refuse('MAINTENANCE_STORED_JOB_INVALID');
    return { deviceId: effect.deviceId, username: effect.username, effect: effect.effect };
  });
  return { id: row.id, requestId: data.requestId, registrationId: plan.registrationId, action: plan.action, status: state,
    confirmed: row.action === 'router_maintenance_confirmed', canConfirm: state === 'awaiting_confirmation' && plan.expiresAt > now,
    createdAt: plan.createdAt, expiresAt: plan.expiresAt, planExpired: plan.expiresAt <= now,
    digest: plan.digest, confirmationText: plan.confirmationText, deviceIds: [...plan.deviceIds], effects,
    errorCode: state === 'needs_review' ? 'MAINTENANCE_REVIEW_REQUIRED' : null };
}

// Internal store only. Protected routes must derive the actor from the trusted authenticated session.
// Confirmation writes an intent, not guest data. The executor must claim, lock and revalidate it.
// Keep executionEnabled false until the worker and its own-job-aware state validation are connected.
export function createRouterMaintenanceStore(options: { pool: Pick<Pool, 'connect'>; executionEnabled?: boolean; forceReleaseEnabled?: boolean; now?: () => number }) {
  const clock = options.now ?? Date.now;
  function now(): number { const value = clock(); if (!Number.isSafeInteger(value) || value < 0) refuse('MAINTENANCE_CLOCK_INVALID'); return value; }
  async function acquire(): Promise<PoolClient> {
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    const connection = options.pool.connect().then(client => {
      if (expired) { client.release(true); refuse('MAINTENANCE_CONNECTION_TIMEOUT'); }
      return client;
    });
    try {
      return await Promise.race([connection, new Promise<PoolClient>((_resolve, reject) => {
        timer = setTimeout(() => { expired = true; reject(new MaintenanceStoreConflict('MAINTENANCE_CONNECTION_TIMEOUT')); }, 5000);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await acquire(); let discard = false;
    try {
      await query(client, 'BEGIN');
      await query(client, "SET LOCAL lock_timeout='3s'");
      await query(client, "SET LOCAL statement_timeout='12s'");
      await query(client, "SET LOCAL idle_in_transaction_session_timeout='15s'");
      const result = await work(client);
      await query(client, 'COMMIT'); return result;
    } catch (error) {
      discard = true; await query(client, 'ROLLBACK').catch(() => undefined); throw error;
    } finally { client.release(discard); }
  }
  async function lockRegistration(client: PoolClient, registrationId: number): Promise<void> {
    if (!validRegistration(registrationId)) refuse('MAINTENANCE_REGISTRATION_INVALID');
    const lock = await query(client, 'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [registrationId]);
    if (lock.rows[0]?.locked !== true) refuse('MAINTENANCE_OPERATION_IN_PROGRESS');
    const owner = await query(client, 'SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE', [registrationId]);
    if (owner.rows.length !== 1) refuse('MAINTENANCE_REGISTRATION_NOT_FOUND');
  }
  async function record(client: PoolClient, actor: string, selection: { id?: string; requestId?: string }, lock = false): Promise<RecordRow | null> {
    const suffix = selection.id ? ' AND a.id=$2::bigint' : selection.requestId ? " AND a.metadata_json->>'requestId'=$2" :
      " AND (a.metadata_json->>'state' IN ('execution_pending','executing','needs_review') OR (a.metadata_json->>'state'='awaiting_confirmation' AND (a.metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000))";
    const result = await query(client, `SELECT a.id::text,a.actor_id,a.target_id,a.action,a.metadata_json FROM public.admin_audit_log a
      WHERE a.actor_type='authentik_user' AND a.actor_id=$1 AND a.target_type='registration'
        AND a.action IN ('router_maintenance_preview','router_maintenance_confirmed')` + suffix +
      ' ORDER BY a.id DESC LIMIT 1' + (lock ? ' FOR UPDATE OF a' : ''), selection.id || selection.requestId ? [actor, selection.id ?? selection.requestId] : [actor]);
    return result.rows.length ? validateRow(result.rows[0], actor) : null;
  }
  async function build(client: PoolClient, actor: string, action: MaintenanceAction, registrationId: number) {
    const database = await loadMaintenanceDatabaseState(client, registrationId);
    const evidence = await loadMaintenanceRouterEvidence(client, now());
    return buildMaintenancePlan({ actor, action, database, ...evidence, now: now() });
  }
  async function batchRecord(client: PoolClient, actor: string, selection: { id?: string; requestId?: string }) {
    const result = await query(client, `SELECT id::text,metadata_json FROM public.admin_audit_log
      WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_maintenance_batch_preview'` +
      (selection.id ? ' AND id=$2::bigint' : " AND metadata_json->>'requestId'=$2") + ' ORDER BY id DESC LIMIT 1', [actor, selection.id ?? selection.requestId]);
    const row = result.rows[0]; if (!row) return null;
    const data = row.metadata_json;
    if (!validRecordId(row.id) || !data || data.schemaVersion !== 1 || !validRequestId(data.requestId) || !actions.has(data.action) || !Array.isArray(data.registrationIds) || !Array.isArray(data.childIds) || data.registrationIds.length < 1 || data.registrationIds.length > 25 || data.childIds.length !== data.registrationIds.length || !data.registrationIds.every(validRegistration) || new Set(data.registrationIds).size !== data.registrationIds.length || !data.childIds.every(validRecordId) || new Set(data.childIds).size !== data.childIds.length) refuse('MAINTENANCE_STORED_JOB_INVALID');
    const jobs = [];
    for (let index = 0; index < data.childIds.length; index++) {
      const child = await record(client, actor, { id: data.childIds[index] });
      if (!child || child.metadata_json.plan.action !== data.action || child.metadata_json.plan.registrationId !== data.registrationIds[index]) refuse('MAINTENANCE_STORED_JOB_INVALID');
      jobs.push(publicJob(child, now()));
    }
    const digest = createHash('sha256').update(JSON.stringify([1,actor,data.requestId,data.action,data.registrationIds,jobs.map(job => [job.id,job.digest])])).digest('hex');
    const confirmationText = 'SAMMELAKTION ' + data.action + ' FÜR REGISTRIERUNGEN ' + data.registrationIds.join(', ') + ' BESTÄTIGEN';
    return { id: row.id as string, requestId: data.requestId as string, action: data.action as MaintenanceAction, registrationIds: [...data.registrationIds] as number[], digest, confirmationText, jobs,
      confirmed: jobs.every(job => job.confirmed), canConfirm: jobs.every(job => job.canConfirm && !job.confirmed) };
  }
  return Object.freeze({
    // Internal capability: protected routes must derive the elevated actor server-side.
    // No guest/router mutation, original success claim, or redispatch occurs here.
    forceRelease: (() => {
      const previewAction='router_maintenance_force_release_preview', doneAction='router_maintenance_force_released';
      const blockedStates=['execution_pending','executing','needs_review'];
      type Item={id:string;registrationId:number;action:string;status:string;previousActor:string;version:string};
      type Approval={schemaVersion:1;requestId:string;registrationIds:number[];items:Item[];createdAt:number;expiresAt:number;digest:string;confirmationText:string;state:'awaiting_confirmation'|'released';releasedAt?:number};
      const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const itemKeys=(items:Item[])=>items.map(item=>[item.id,item.registrationId,item.action,item.status,item.previousActor,item.version]);
      function ids(value:number[]):number[] {
        if (!Array.isArray(value)||value.length<1||value.length>25||!value.every(validRegistration)||new Set(value).size!==value.length) refuse('FORCE_RELEASE_SELECTION_INVALID');
        return [...value].sort((a,b)=>a-b);
      }
      function checksum(actor:string,data:Omit<Approval,'digest'>|Approval):string {
        return hash([1,'maintenance_force_release',actor,data.requestId,data.registrationIds,itemKeys(data.items),data.createdAt,data.expiresAt,data.confirmationText]);
      }
      function view(id:string,data:Approval) {
        return {id,requestId:data.requestId,registrationIds:[...data.registrationIds],items:data.items.map(item=>({...item})),digest:data.digest,confirmationText:data.confirmationText,expiresAt:data.expiresAt,
          status:data.state,canConfirm:data.state==='awaiting_confirmation'&&now()>=data.createdAt&&data.expiresAt>now(),releasedAt:data.releasedAt??null,originalSuccessClaimed:false};
      }
      async function load(client:PoolClient,actor:string,key:{id?:string;requestId?:string},lock=false) {
        const found=await query(client,`SELECT id::text,action,metadata_json FROM public.admin_audit_log
          WHERE actor_type='authentik_user' AND actor_id=$1 AND target_type='maintenance_force_release'
            AND action IN ($3,$4)`+(key.id?' AND id=$2::bigint':" AND metadata_json->>'requestId'=$2")+' ORDER BY id DESC LIMIT 1'+(lock?' FOR UPDATE':''),[actor,key.id??key.requestId,previewAction,doneAction]);
        const row=found.rows[0];if (!row) return null;const data=row.metadata_json as Approval;
        if (!validRecordId(row.id)||!data||data.schemaVersion!==1||!validRequestId(data.requestId)||data.requestId!==data.requestId.toLowerCase()||JSON.stringify(ids(data.registrationIds))!==JSON.stringify(data.registrationIds)||
            !Array.isArray(data.items)||data.items.length<1||data.items.length>1000||new Set(data.items.map(item=>item?.id)).size!==data.items.length||
            data.items.some(item=>!item||!validRecordId(item.id)||!data.registrationIds.includes(item.registrationId)||!actions.has(item.action as MaintenanceAction)||!blockedStates.includes(item.status)||typeof item.previousActor!=='string'||item.previousActor.length>256||!/^[a-f0-9]{64}$/.test(item.version))||
            !Number.isSafeInteger(data.createdAt)||!Number.isSafeInteger(data.expiresAt)||data.createdAt<0||data.expiresAt-data.createdAt!==120000||typeof data.confirmationText!=='string'||data.confirmationText.length>2000||
            !['awaiting_confirmation','released'].includes(data.state)||(row.action===doneAction)!==(data.state==='released')||data.state==='released'&&(!Number.isSafeInteger(data.releasedAt)||data.releasedAt!<data.createdAt)||checksum(actor,data)!==data.digest) refuse('FORCE_RELEASE_STORED_INVALID');
        return {id:row.id as string,data};
      }
      async function snapshot(client:PoolClient,registrationIds:number[],lock=false):Promise<Item[]> {
        const selected=await query(client,`SELECT id::text,actor_id,target_id,metadata_json FROM public.admin_audit_log
          WHERE actor_type='authentik_user' AND action='router_maintenance_confirmed' AND target_type='registration'
            AND target_id=ANY($1::text[]) AND metadata_json->>'state' IN ('execution_pending','executing','needs_review')
          ORDER BY id LIMIT 1001`+(lock?' FOR UPDATE':''),[registrationIds.map(String)]);
        if (selected.rows.length>1000) refuse('FORCE_RELEASE_SELECTION_TOO_LARGE');
        return selected.rows.map(row=>{
          const plan=row.metadata_json?.plan,registrationId=Number(row.target_id);
          if (!validRecordId(row.id)||!registrationIds.includes(registrationId)||!plan||plan.registrationId!==registrationId||plan.actor!==row.actor_id||!actions.has(plan.action)||row.metadata_json.schemaVersion!==1||
              typeof row.actor_id!=='string'||!row.actor_id||row.actor_id.length>256) refuse('FORCE_RELEASE_STORED_INVALID');
          return {id:row.id,registrationId,action:plan.action,status:row.metadata_json.state,previousActor:row.actor_id,version:hash(row.metadata_json)};
        });
      }
      return Object.freeze({
        async preview(actor:string,input:{requestId:string;registrationIds:number[]}) {
          checkActor(actor);if (!validRequestId(input.requestId)) refuse('FORCE_RELEASE_SELECTION_INVALID');
          const registrationIds=ids(input.registrationIds),requestId=input.requestId.toLowerCase();
          return transaction(async client=>{
            const serial=await query(client,"SELECT pg_try_advisory_xact_lock(hashtext('maintenance-force-release'),hashtext($1)) AS locked",[actor+':'+requestId]);
            if (serial.rows[0]?.locked!==true) refuse('FORCE_RELEASE_REQUEST_IN_PROGRESS');
            const previous=await load(client,actor,{requestId});
            if (previous) {if(JSON.stringify(previous.data.registrationIds)!==JSON.stringify(registrationIds)) refuse('FORCE_RELEASE_REQUEST_REUSED');return view(previous.id,previous.data);}
            const items=await snapshot(client,registrationIds);if (!items.length) refuse('FORCE_RELEASE_NO_MAINTENANCE_BLOCKERS');
            const createdAt=now(),confirmationText='WARTUNGSSPERREN FUER REGISTRIERUNGEN '+registrationIds.join(', ')+' ZWANGSWEISE AUFHEBEN';
            const unsigned:Omit<Approval,'digest'>={schemaVersion:1,requestId,registrationIds,items,createdAt,expiresAt:createdAt+120000,confirmationText,state:'awaiting_confirmation'};
            const data:Approval={...unsigned,digest:checksum(actor,unsigned)};
            const saved=await query(client,"INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,$2,'maintenance_force_release',$3,'success',$4::jsonb) RETURNING id::text",[actor,previewAction,requestId,JSON.stringify(data)]);
            if (saved.rows.length!==1||!validRecordId(saved.rows[0].id)) refuse('FORCE_RELEASE_PREVIEW_UNCONFIRMED');
            return view(saved.rows[0].id,data);
          });
        },
        async get(actor:string,id:string) {
          checkActor(actor);if (!validRecordId(id)) refuse('FORCE_RELEASE_SELECTION_INVALID');
          return transaction(async client=>{const found=await load(client,actor,{id});return found?view(found.id,found.data):null;});
        },
        async confirm(actor:string,input:{id:string;digest:string;confirmationText:string;confirmed:boolean}) {
          checkActor(actor);
          if (!validRecordId(input.id)||typeof input.digest!=='string'||!/^[a-f0-9]{64}$/.test(input.digest)||typeof input.confirmationText!=='string'||input.confirmationText.length>2000||input.confirmed!==true) refuse('FORCE_RELEASE_CONFIRMATION_INVALID');
          if (options.forceReleaseEnabled!==true) refuse('FORCE_RELEASE_DISABLED');
          return transaction(async client=>{
            const found=await load(client,actor,{id:input.id},true);if (!found) refuse('FORCE_RELEASE_PREVIEW_NOT_FOUND');const data=found.data;
            if (data.digest!==input.digest||data.confirmationText!==input.confirmationText) refuse('FORCE_RELEASE_CONFIRMATION_INVALID');
            if (data.state==='released') return view(found.id,data);
            const at=now();if(at<data.createdAt||at>=data.expiresAt) refuse('FORCE_RELEASE_PREVIEW_EXPIRED');
            const current=await snapshot(client,data.registrationIds,true);
            if(JSON.stringify(itemKeys(current))!==JSON.stringify(itemKeys(data.items))) refuse('FORCE_RELEASE_PREVIEW_CHANGED');
            for (const item of current) {
              const changed=await query(client,`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object(
                'state','cancelled','claimFingerprint',NULL,'leaseUntil',NULL,'completedAt',$4::bigint,
                'forceRelease',jsonb_build_object('approvalId',$5::text,'actor',$6::text,'previousState',$3::text,'originalOutcome','unresolved'))
                WHERE id=$1::bigint AND action='router_maintenance_confirmed' AND target_type='registration' AND target_id=$2::text
                  AND metadata_json->>'state'=$3 RETURNING id::text`,[item.id,item.registrationId,item.status,at,found.id,actor]);
              if(changed.rows.length!==1) refuse('FORCE_RELEASE_WRITE_UNCONFIRMED');
            }
            const released:Approval={...data,state:'released',releasedAt:at};
            const receipt=await query(client,"UPDATE public.admin_audit_log SET action=$3,metadata_json=$4::jsonb WHERE id=$1::bigint AND actor_id=$2 AND action=$5 RETURNING id::text",[found.id,actor,doneAction,JSON.stringify(released),previewAction]);
            if(receipt.rows.length!==1) refuse('FORCE_RELEASE_WRITE_UNCONFIRMED');
            return view(found.id,released);
          });
        }
      });
    })(),
    async confirmBatch(actor: string, input: { id: string; digest: string; confirmationText: string; confirmed: boolean }) {
      checkActor(actor);
      if (!validRecordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmationText.length > 2000 || input.confirmed !== true) refuse('MAINTENANCE_CONFIRMATION_INVALID');
      if (options.executionEnabled !== true) refuse('MAINTENANCE_EXECUTOR_UNAVAILABLE');
      return transaction(async client => {
        const locked = await query(client, "SELECT id::text,metadata_json FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_maintenance_batch_preview' AND id=$2::bigint FOR UPDATE", [actor,input.id]);
        if (locked.rows.length !== 1) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        const batch = await batchRecord(client, actor, { id: input.id });
        if (!batch) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        if (batch.digest !== input.digest || batch.confirmationText !== input.confirmationText) refuse('MAINTENANCE_CONFIRMATION_INVALID');
        if (batch.confirmed) return batch;
        if (!batch.canConfirm || batch.jobs.some(job => job.confirmed)) refuse('MAINTENANCE_PREVIEW_NOT_CONFIRMABLE');
        for (const registrationId of batch.registrationIds) await lockRegistration(client, registrationId);
        const children: RecordRow[] = [];
        for (const job of batch.jobs) {
          const child = await record(client, actor, { id: job.id }, true);
          if (!child || child.action !== 'router_maintenance_preview' || child.metadata_json.state !== 'awaiting_confirmation' || child.metadata_json.plan.digest !== job.digest) refuse('MAINTENANCE_PLAN_CHANGED');
          const fresh = await build(client, actor, batch.action, child.metadata_json.plan.registrationId);
          assertMaintenancePlanCurrent(child.metadata_json.plan, fresh, actor, now()); children.push(child);
        }
        for (const child of children) {
          const saved = await query(client, `UPDATE public.admin_audit_log SET action='router_maintenance_confirmed',
            metadata_json=metadata_json||jsonb_build_object('state','execution_pending','confirmedAt',$3::bigint)
            WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND action='router_maintenance_preview'
              AND metadata_json->>'state'='awaiting_confirmation' AND metadata_json->'plan'->>'digest'=$4
              AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id::text`, [child.id,actor,now(),child.metadata_json.plan.digest]);
          if (saved.rows.length !== 1) refuse('MAINTENANCE_CONFIRMATION_UNCONFIRMED');
        }
        const accepted = await batchRecord(client, actor, { id: input.id }); if (!accepted?.confirmed) refuse('MAINTENANCE_CONFIRMATION_UNCONFIRMED'); return accepted;
      });
    },
    async cancelBatch(actor: string, id: string) {
      checkActor(actor); if (!validRecordId(id)) refuse('MAINTENANCE_SELECTION_INVALID');
      return transaction(async client => {
        const locked = await query(client, "SELECT id::text,metadata_json FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_maintenance_batch_preview' AND id=$2::bigint FOR UPDATE", [actor,id]);
        if (locked.rows.length !== 1) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        const batch = await batchRecord(client, actor, { id }); if (!batch) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        for (const registrationId of batch.registrationIds) await lockRegistration(client, registrationId);
        for (const job of batch.jobs) {
          const child = await record(client, actor, { id: job.id }, true);
          if (!child || child.action !== 'router_maintenance_preview' || !['awaiting_confirmation','cancelled'].includes(child.metadata_json.state)) refuse('MAINTENANCE_ALREADY_CONFIRMED');
          if (child.metadata_json.state === 'cancelled') continue;
          await query(client, "UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','cancelled','completedAt',$3::bigint) WHERE id=$1::bigint AND actor_id=$2 AND action='router_maintenance_preview'", [child.id,actor,now()]);
        }
        const cancelled = await batchRecord(client, actor, { id }); if (!cancelled || cancelled.jobs.some(job => job.status !== 'cancelled')) refuse('MAINTENANCE_CANCEL_UNCONFIRMED'); return cancelled;
      });
    },
    async getBatch(actor: string, id: string) {
      checkActor(actor); if (!validRecordId(id)) refuse('MAINTENANCE_SELECTION_INVALID');
      return transaction(client => batchRecord(client, actor, { id }));
    },
    async previewBatch(actor: string, input: { requestId: string; action: MaintenanceAction; registrationIds: number[] }) {
      checkActor(actor);
      if (!validRequestId(input.requestId) || !actions.has(input.action) || !Array.isArray(input.registrationIds)) refuse('MAINTENANCE_SELECTION_INVALID');
      const selected = normalizeBatchSelection(input.action, input.registrationIds.map(registrationId => ({ kind: 'registration', registrationId })));
      const registrationIds = selected.map(target => target.kind === 'registration' ? target.registrationId : 0).sort((a,b) => a-b);
      const requestId = input.requestId.toLowerCase();
      return transaction(async client => {
        const lock = await query(client, "SELECT pg_try_advisory_xact_lock(hashtext('router-maintenance-batch'),hashtext($1)) AS locked", [actor + ':' + requestId]);
        if (lock.rows[0]?.locked !== true) refuse('MAINTENANCE_REQUEST_IN_PROGRESS');
        const previous = await batchRecord(client, actor, { requestId });
        if (previous) { if (previous.action !== input.action || JSON.stringify(previous.registrationIds) !== JSON.stringify(registrationIds)) refuse('MAINTENANCE_REQUEST_REUSED'); return previous; }
        for (const registrationId of registrationIds) await lockRegistration(client, registrationId);
        const childIds: string[] = [];
        for (const registrationId of registrationIds) {
          const plan = await build(client, actor, input.action, registrationId);
          const hash = createHash('sha256').update(JSON.stringify([actor,requestId,input.action,registrationId])).digest('hex');
          const childRequestId = hash.slice(0,8) + '-' + hash.slice(8,12) + '-' + hash.slice(12,16) + '-' + hash.slice(16,20) + '-' + hash.slice(20,32);
          const metadata: Metadata = { schemaVersion: 1, requestId: childRequestId, state: 'awaiting_confirmation', plan };
          const child = await query(client, "INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,'router_maintenance_preview','registration',$2,'success',$3::jsonb) RETURNING id::text", [actor,String(registrationId),JSON.stringify(metadata)]);
          if (!child.rows[0] || !validRecordId(child.rows[0].id)) refuse('MAINTENANCE_PREVIEW_UNCONFIRMED'); childIds.push(child.rows[0].id);
        }
        const parent = await query(client, "INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,'router_maintenance_batch_preview','registration',$2,'success',$3::jsonb) RETURNING id::text", [actor,String(registrationIds[0]),JSON.stringify({ schemaVersion: 1,requestId,action: input.action,registrationIds,childIds })]);
        if (!parent.rows[0] || !validRecordId(parent.rows[0].id)) refuse('MAINTENANCE_PREVIEW_UNCONFIRMED');
        const batch = await batchRecord(client, actor, { id: parent.rows[0].id }); if (!batch) refuse('MAINTENANCE_PREVIEW_UNCONFIRMED'); return batch;
      });
    },
    async get(actor: string, selection: { id?: string; requestId?: string } = {}) {
      checkActor(actor);
      if (selection.id !== undefined && !validRecordId(selection.id) || selection.requestId !== undefined && !validRequestId(selection.requestId) ||
          selection.id !== undefined && selection.requestId !== undefined) refuse('MAINTENANCE_SELECTION_INVALID');
      const normalized = selection.requestId ? { requestId: selection.requestId.toLowerCase() } : selection;
      return transaction(async client => { const value = await record(client, actor, normalized); return value ? publicJob(value, now()) : null; });
    },
    async preview(actor: string, input: { requestId: string; action: MaintenanceAction; registrationId: number }) {
      checkActor(actor);
      if (!validRequestId(input.requestId) || !actions.has(input.action) || !validRegistration(input.registrationId)) refuse('MAINTENANCE_SELECTION_INVALID');
      const requestId = input.requestId.toLowerCase();
      return transaction(async client => {
        await lockRegistration(client, input.registrationId);
        const requestLock = await query(client, "SELECT pg_try_advisory_xact_lock(hashtext('router-maintenance-request'),hashtext($1)) AS locked", [actor + ':' + requestId]);
        if (requestLock.rows[0]?.locked !== true) refuse('MAINTENANCE_REQUEST_IN_PROGRESS');
        const previous = await record(client, actor, { requestId });
        if (previous) {
          if (previous.metadata_json.plan.registrationId !== input.registrationId || previous.metadata_json.plan.action !== input.action) refuse('MAINTENANCE_REQUEST_REUSED');
          return publicJob(previous, now());
        }
        const plan = await build(client, actor, input.action, input.registrationId);
        const metadata: Metadata = { schemaVersion: 1, requestId, state: 'awaiting_confirmation', plan };
        const inserted = await query(client, `INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('authentik_user',$1,'router_maintenance_preview','registration',$2,'success',$3::jsonb) RETURNING id::text`,
          [actor, String(input.registrationId), JSON.stringify(metadata)]);
        if (inserted.rows.length !== 1) refuse('MAINTENANCE_PREVIEW_UNCONFIRMED');
        const value = await record(client, actor, { id: inserted.rows[0].id });
        if (!value) refuse('MAINTENANCE_PREVIEW_UNCONFIRMED');
        return publicJob(value, now());
      });
    },
    async confirm(actor: string, input: { id: string; digest: string; confirmationText: string; confirmed: boolean }) {
      checkActor(actor);
      if (!validRecordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) ||
          typeof input.confirmationText !== 'string' || input.confirmationText.length > 2000 || input.confirmed !== true) refuse('MAINTENANCE_CONFIRMATION_INVALID');
      if (options.executionEnabled !== true) refuse('MAINTENANCE_EXECUTOR_UNAVAILABLE');
      return transaction(async client => {
        const candidate = await record(client, actor, { id: input.id });
        if (!candidate) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        const plan = candidate.metadata_json.plan;
        if (plan.digest !== input.digest || plan.confirmationText !== input.confirmationText) refuse('MAINTENANCE_CONFIRMATION_INVALID');
        if (candidate.action === 'router_maintenance_confirmed') return publicJob(candidate, now());
        await lockRegistration(client, plan.registrationId);
        const current = await record(client, actor, { id: input.id }, true);
        if (!current || current.metadata_json.plan.digest !== input.digest || current.metadata_json.plan.confirmationText !== input.confirmationText) refuse('MAINTENANCE_PLAN_CHANGED');
        if (current.action === 'router_maintenance_confirmed') return publicJob(current, now());
        if (current.metadata_json.state !== 'awaiting_confirmation') refuse('MAINTENANCE_PREVIEW_NOT_CONFIRMABLE');
        const fresh = await build(client, actor, plan.action, plan.registrationId);
        assertMaintenancePlanCurrent(current.metadata_json.plan, fresh, actor, now());
        const saved = await query(client, `UPDATE public.admin_audit_log SET action='router_maintenance_confirmed',
          metadata_json=metadata_json||jsonb_build_object('state','execution_pending','confirmedAt',$3::bigint)
          WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND action='router_maintenance_preview'
            AND metadata_json->>'state'='awaiting_confirmation' AND metadata_json->'plan'->>'digest'=$4
            AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id::text`,
          [input.id, actor, now(), input.digest]);
        if (saved.rows.length !== 1) refuse('MAINTENANCE_CONFIRMATION_UNCONFIRMED');
        const value = await record(client, actor, { id: input.id });
        if (!value) refuse('MAINTENANCE_CONFIRMATION_UNCONFIRMED');
        return publicJob(value, now());
      });
    },
    async cancel(actor: string, id: string) {
      checkActor(actor); if (!validRecordId(id)) refuse('MAINTENANCE_SELECTION_INVALID');
      return transaction(async client => {
        const value = await record(client, actor, { id }, true);
        if (!value) refuse('MAINTENANCE_PREVIEW_NOT_FOUND');
        if (value.metadata_json.state === 'cancelled') return publicJob(value, now());
        if (value.action !== 'router_maintenance_preview' || value.metadata_json.state !== 'awaiting_confirmation') refuse('MAINTENANCE_ALREADY_CONFIRMED');
        await query(client, `UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','cancelled','completedAt',$3::bigint)
          WHERE id=$1::bigint AND actor_id=$2 AND action='router_maintenance_preview'`, [id, actor, now()]);
        const cancelled = await record(client, actor, { id });
        if (!cancelled) refuse('MAINTENANCE_CANCEL_UNCONFIRMED');
        return publicJob(cancelled, now());
      });
    }
  });
}
