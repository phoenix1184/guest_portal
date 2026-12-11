import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRouterCleanupBatchPlan as build } from '../dist/admin-prod-src-router-cleanup-batch-plan.js';

const at = 1000000;
const key = n => '00000000-0000-4000-8000-' + n.toString(16).padStart(12,'0');
function fixture(count = 2) {
  const actor = 'cleanup-test-actor';
  const targets = Array.from({ length: count },(_,i) => ({ kind: 'router',username: `guest-${i+1}-${i+1}-abcdef12` }));
  const jobs = targets.map((target,i) => ({ id: key(i+10),requested_by: actor,target_username: target.username,
    status: 'awaiting_confirmation',confirmed_digest: null,plan_digest: 'a'.repeat(64),
    plan_expires_at: new Date(at+60000+i),plan_json: { version: 2,actor,username: target.username,
      registrationId: i+1,createdAt: at-1000,digest: 'a'.repeat(64),databaseDigest: 'c'.repeat(64),
      entries: { users: [{ id: '*1',username: target.username }],sessions: [],cookies: [] } } }));
  return { actor,requestId: key(1),targets,jobs,now: at };
}
function rejected(change,code) {
  const input = fixture(); change(input);
  if (code) assert.throws(() => build(input),{ message: code });
  else assert.throws(() => build(input));
}

test('Cleanup batch plan: complete preview binds every target and uses the earliest expiry', () => {
  const input = fixture(), result = build(input);
  assert.equal(result.action,'delete_router'); assert.equal(result.schemaVersion,1);
  assert.deepEqual(result.targets,input.targets); assert.equal(result.items.length,2);
  assert.equal(result.expiresAt,at+60000); assert.match(result.digest,/^[a-f0-9]{64}$/);
  assert.equal(result.confirmationText,'DELETE ROUTER ONLY: 2 TARGETS; CHECKSUM ' + result.digest);
  assert.deepEqual(result.items.map(item => item.jobId),input.jobs.map(job => job.id));
});
test('Cleanup batch plan: target, job and entry ordering do not change the plan', () => {
  const input = fixture();
  input.jobs[0].plan_json.entries.sessions = [{ id: '*3',username: input.targets[0].username },{ id: '*2',username: input.targets[0].username }];
  const original = build(input); input.targets.reverse(); input.jobs.reverse();
  for (const job of input.jobs) job.plan_json.entries.sessions.reverse();
  assert.deepEqual(build(input),original);
});
test('Cleanup batch plan: scope, actor, request, child and evidence changes alter the checksum', () => {
  const baseline = build(fixture()).digest;
  for (const change of [
    f => { f.requestId = key(2); },
    f => { f.actor = 'another-actor'; for (const job of f.jobs) { job.requested_by = f.actor; job.plan_json.actor = f.actor; } },
    f => { f.jobs[0].id = key(100); },
    f => { f.jobs[0].plan_digest = 'b'.repeat(64); f.jobs[0].plan_json.digest = 'b'.repeat(64); },
    f => { f.jobs[0].plan_json.databaseDigest = 'd'.repeat(64); },
    f => { f.jobs[0].plan_expires_at = new Date(at+50000); },
    f => { f.jobs[0].plan_json.entries.users[0].id = '*2'; },
    f => { f.targets.pop(); f.jobs.pop(); }
  ]) { const input = fixture(); change(input); assert.notEqual(build(input).digest,baseline); }
});
test('Cleanup batch plan: selection accepts 1 and 25 targets and rejects empty, oversized, duplicate or mixed selections', () => {
  for (const count of [1,25]) assert.equal(build(fixture(count)).items.length,count);
  for (const count of [0,26]) assert.throws(() => build(fixture(count)));
  rejected(f => { f.targets[1] = { ...f.targets[0] }; });
  rejected(f => { f.targets[1] = { kind: 'registration',registrationId: 2 }; });
});
test('Cleanup batch plan: missing, extra, repeated or mismatched child jobs fail closed', () => {
  rejected(f => { f.jobs.pop(); },'CLEANUP_BATCH_SELECTION_INVALID');
  rejected(f => { f.jobs.push(structuredClone(f.jobs[0])); },'CLEANUP_BATCH_SELECTION_INVALID');
  rejected(f => { f.jobs[1].id = f.jobs[0].id; },'CLEANUP_BATCH_SELECTION_INVALID');
  rejected(f => { f.jobs[0].target_username = 'guest-99-99-abcdef12'; },'CLEANUP_BATCH_OWNERSHIP_INVALID');
});
test('Cleanup batch plan: actor and stored owner bindings cannot be transplanted', () => {
  rejected(f => { f.jobs[0].requested_by = 'other'; },'CLEANUP_BATCH_OWNERSHIP_INVALID');
  rejected(f => { f.jobs[0].plan_json.actor = 'other'; },'CLEANUP_BATCH_PLAN_INVALID');
  for (const actor of ['', ' actor', 'system:worker', 'actor\n']) rejected(f => { f.actor = actor; },'CLEANUP_BATCH_ACTOR_INVALID');
});
test('Cleanup batch plan: unfinished, confirmed and terminal jobs cannot yield a confirmation plan', () => {
  for (const status of ['preview_pending','preview_running','execution_pending','executing','succeeded','failed','needs_review','expired','cancelled']) {
    rejected(f => { f.jobs[0].status = status; },'CLEANUP_BATCH_PREVIEW_NOT_READY');
  }
  rejected(f => { f.jobs[0].confirmed_digest = f.jobs[0].plan_digest; },'CLEANUP_BATCH_PREVIEW_NOT_READY');
});
test('Cleanup batch plan: expiry boundary, malformed dates, future creation and invalid clock are rejected', () => {
  for (const expires of [new Date(at),new Date(at-1),new Date(NaN),'invalid',null]) rejected(f => { f.jobs[0].plan_expires_at = expires; },'CLEANUP_BATCH_PREVIEW_EXPIRED');
  rejected(f => { f.jobs[0].plan_json.createdAt = at+1; },'CLEANUP_BATCH_PLAN_INVALID');
  for (const now of [NaN,Infinity,-1,1.5]) rejected(f => { f.now = now; },'CLEANUP_BATCH_SELECTION_INVALID');
  const f = fixture(), expected = build(f); f.now++; assert.equal(build(f).digest,expected.digest);
  f.jobs[0].plan_expires_at = f.jobs[0].plan_expires_at.toISOString(); assert.deepEqual(build(f),expected);
});
test('Cleanup batch plan: invalid version, registration, username and digest bindings are rejected', () => {
  for (const [field,value] of [['version',1],['registrationId',99],['username','guest-99-99-abcdef12'],['digest','b'.repeat(64)],['databaseDigest','invalid']]) {
    rejected(f => { f.jobs[0].plan_json[field] = value; },'CLEANUP_BATCH_PLAN_INVALID');
  }
  rejected(f => { f.jobs[0].plan_digest = 'invalid'; },'CLEANUP_BATCH_PLAN_INVALID');
});
test('Cleanup batch plan: protected, invalid, duplicate and foreign router identities are rejected', () => {
  for (const id of ['*0','*000','invalid','']) rejected(f => { f.jobs[0].plan_json.entries.users[0].id = id; },'CLEANUP_BATCH_IDENTITY_CONFLICT');
  rejected(f => { f.jobs[0].plan_json.entries.users[0].username = f.targets[1].username; },'CLEANUP_BATCH_IDENTITY_CONFLICT');
  rejected(f => { f.jobs[0].plan_json.entries.sessions = [{ id: '*a',username: f.targets[0].username },{ id: '*A',username: f.targets[0].username }]; },'CLEANUP_BATCH_IDENTITY_CONFLICT');
  rejected(f => { delete f.jobs[0].plan_json.entries.cookies; },'CLEANUP_BATCH_PLAN_INVALID');
});
test('Cleanup batch plan: per-target item and user limits are enforced', () => {
  rejected(f => { f.jobs[0].plan_json.entries.sessions = Array.from({ length: 100 },(_,i) => ({ id: '*' + (i+1).toString(16),username: f.targets[0].username })); },'CLEANUP_BATCH_TARGET_TOO_LARGE');
  rejected(f => { f.jobs[0].plan_json.entries.sessions = Array(101).fill({ id: '*2',username: f.targets[0].username }); },'CLEANUP_BATCH_PLAN_INVALID');
  rejected(f => { f.jobs[0].plan_json.entries.users.push({ id: '*2',username: f.targets[0].username }); },'CLEANUP_BATCH_TARGET_TOO_LARGE');
});
test('Cleanup batch plan: construction does not mutate inputs or retain mutable preview entries', () => {
  const input = fixture(), before = structuredClone(input), result = build(input);
  assert.deepEqual(input,before);
  result.items[0].preview.users[0].id = '*F'; result.targets[0].username = 'changed';
  assert.deepEqual(input,before);
});

import { createHash as cleanupHash } from 'node:crypto';
import { createRouterCleanupBatchStore as createCleanupStore } from '../dist/admin-prod-src-router-cleanup-batch-store.js';
function storeHarness(executionEnabled=true) {
  const h={state:{parent:null,jobs:[]},trace:[],connections:0,releases:[],fault:'',time:at};
  const pool={async connect() { h.connections++; let backup,readOnly=false;
    return {release(discard) { h.releases.push(discard); },async query(command,values=[]) {
      const text=(typeof command==='string'?command:command.text).replace(/\s+/g,' ').trim(); if(typeof command!=='string') values=command.values??[];
      h.trace.push(text); const out=rows=>({rows});
      if(text.startsWith('BEGIN')) { backup=structuredClone(h.state); readOnly=text.includes('READ ONLY'); return out([]); }
      if(text.startsWith('SET LOCAL')) return out([]);
      if(text==='ROLLBACK') { h.state=backup; return out([]); }
      if(text==='COMMIT') { if(h.fault==='commit') throw new Error('simulated commit failure'); return out([]); }
      if(readOnly&&/^(INSERT|UPDATE|DELETE|TRUNCATE)\b/.test(text)) throw new Error('read-only violation');
      if(text.startsWith('SELECT pg_try_advisory')) return out([{locked:h.fault!=='locked'}]);
      if(text.startsWith('INSERT INTO public.router_cleanup_jobs')) { for(let i=0;i<values[0].length;i++) { h.state.jobs.push({id:values[0][i],requested_by:values[1],target_username:values[2][i],status:'preview_pending',claim_token:null,confirmed_digest:null,plan_json:null,plan_digest:null,plan_expires_at:null,result_json:null,error_code:null}); if(h.fault==='children') throw new Error('simulated partial child insert'); } return out(values[0].map(id=>({id}))); }
      if(text.startsWith('INSERT INTO public.admin_audit_log')) { if(h.fault==='parent') throw new Error('simulated parent failure'); h.state.parent={id:'100',actor:values[0],data:JSON.parse(values[2])}; return out([{id:'100'}]); }
      if(text.startsWith('SELECT id::text,metadata_json FROM public.admin_audit_log')) { const p=h.state.parent; return out(p&&p.actor===values[0]&&(text.includes('AND id=$2::bigint')?p.id:p.data.requestId)===values[1]?[structuredClone({id:p.id,metadata_json:p.data})]:[]); }
      if(text.startsWith('SELECT id,requested_by,target_username')) return out(structuredClone(h.state.jobs.filter(j=>j.requested_by===values[0]&&values[1].includes(j.id))));
      if(text.startsWith('SELECT access_revoked_at')) return out(h.fault==='database-changed'?[{access_revoked_at:null,cleanup_allowed:true}]:[]);
      if(text.startsWith('WITH inventory AS')) return out([]);
      if(text.startsWith('SELECT EXISTS(')) return out([{busy:h.fault==='busy'}]);
      if(text.startsWith('UPDATE public.router_cleanup_jobs')) { const confirm=text.includes("SET status='execution_pending'"); let selected=h.state.jobs.filter(j=>j.requested_by===values[0]&&values[1].includes(j.id)&&j.claim_token===null&&j.confirmed_digest===null&&(confirm?j.status==='awaiting_confirmation'&&new Date(j.plan_expires_at).getTime()>h.time:['preview_pending','awaiting_confirmation'].includes(j.status))); if(h.fault==='partial') selected=selected.slice(0,1); for(const j of selected) { j.status=confirm?'execution_pending':'cancelled'; if(confirm) j.confirmed_digest=j.plan_digest; } return out(selected.map(j=>({id:j.id}))); }
      if(text.startsWith('UPDATE public.admin_audit_log')) { if(h.fault==='save') throw new Error('simulated parent update failure'); if(h.state.parent?.id!==values[0]) return out([]); h.state.parent.data=JSON.parse(values[1]); return out([{id:values[0]}]); }
      throw new Error('Unexpected mock SQL: '+text);
    }};
  }};
  h.store=createCleanupStore({pool,executionEnabled,now:()=>h.time});
  h.ready=()=>{ for(const j of h.state.jobs) { const p={version:2,actor:j.requested_by,username:j.target_username,registrationId:Number(j.target_username.split('-')[1]),createdAt:at-1000,databaseDigest:cleanupHash('sha256').update(JSON.stringify([null,[]])).digest('hex'),entries:{users:[{id:'*1',username:j.target_username}],sessions:[],cookies:[]}}; p.digest=cleanupHash('sha256').update(JSON.stringify([2,p.actor,p.username,p.registrationId,p.createdAt,p.databaseDigest,[['*1',p.username]],[],[]])).digest('hex'); Object.assign(j,{status:'awaiting_confirmation',plan_json:p,plan_digest:p.digest,plan_expires_at:new Date(p.createdAt+120000)}); }};
  return h;
}
async function readyStore(h) { const f=fixture(); const batch=await h.store.previewBatch(f.actor,{requestId:f.requestId,targets:f.targets}); h.ready(); const ready=await h.store.getBatch(f.actor,{id:batch.id}); return {actor:f.actor,batch:ready,input:{id:ready.id,digest:ready.digest,confirmationText:ready.confirmationText,confirmed:true}}; }
test('Cleanup batch store: preview replay is stable and status uses a read-only transaction',async()=>{const h=storeHarness(),f=fixture(),a=await h.store.previewBatch(f.actor,{requestId:f.requestId,targets:f.targets}); assert.equal(a.canConfirm,false); assert.equal(h.state.jobs.length,2); h.trace=[]; const b=await h.store.previewBatch(f.actor,{requestId:f.requestId,targets:[...f.targets].reverse()}); assert.equal(a.id,b.id); assert.ok(!h.trace.some(s=>/^(INSERT|UPDATE)\b/.test(s))); h.trace=[]; await h.store.getBatch(f.actor,{requestId:f.requestId}); assert.ok(h.trace[0].includes('REPEATABLE READ READ ONLY')); assert.ok(!h.trace.some(s=>/^(INSERT|UPDATE|DELETE|TRUNCATE)\b/.test(s)));});
for(const fault of ['children','parent','commit']) test('Cleanup batch store: preview fully rolls back / '+fault,async()=>{const h=storeHarness(),f=fixture(); h.fault=fault; await assert.rejects(h.store.previewBatch(f.actor,{requestId:f.requestId,targets:f.targets})); assert.deepEqual(h.state,{parent:null,jobs:[]}); assert.equal(h.releases.at(-1),true);});
test('Cleanup batch store: another actor cannot read or confirm the parent',async()=>{const h=storeHarness(),r=await readyStore(h); assert.equal(await h.store.getBatch('other',{id:r.input.id}),null); await assert.rejects(h.store.confirmBatch('other',r.input),{message:'CLEANUP_BATCH_NOT_FOUND'}); assert.ok(h.state.jobs.every(j=>j.confirmed_digest===null));});
test('Cleanup batch store: exact confirmation queues once; replay after expiry only reads outcomes',async()=>{const h=storeHarness(),r=await readyStore(h),accepted=await h.store.confirmBatch(r.actor,r.input); assert.equal(accepted.confirmed,true); assert.equal(accepted.status,'in_progress'); assert.ok(h.state.jobs.every(j=>j.status==='execution_pending')); h.time=at+300000; h.state.jobs[0].status='succeeded'; h.state.jobs[0].result_json={status:'succeeded',removed:1}; h.state.jobs[1].status='expired'; h.trace=[]; const replay=await h.store.confirmBatch(r.actor,r.input); assert.equal(replay.status,'partial_success'); assert.ok(!h.trace.some(s=>/^(INSERT|UPDATE)\b/.test(s)));});
for(const fault of ['digest','text','explicit','database-changed','busy','partial','save','commit']) test('Cleanup batch store: confirmation rejects or rolls back every child / '+fault,async()=>{const h=storeHarness(),r=await readyStore(h); h.fault=fault; const input={...r.input}; if(fault==='digest') input.digest='f'.repeat(64); if(fault==='text') input.confirmationText+=' changed'; if(fault==='explicit') input.confirmed=false; await assert.rejects(h.store.confirmBatch(r.actor,input)); assert.equal(h.state.parent.data.state,'preview'); assert.ok(h.state.jobs.every(j=>j.status==='awaiting_confirmation'&&j.confirmed_digest===null));});
test('Cleanup batch store: cancel is atomic and idempotent and forbids later confirmation',async()=>{const h=storeHarness(),f=fixture(),b=await h.store.previewBatch(f.actor,{requestId:f.requestId,targets:f.targets}); const input={id:b.id,confirmed:true}; assert.equal((await h.store.cancelBatch(f.actor,input)).status,'cancelled'); assert.ok(h.state.jobs.every(j=>j.status==='cancelled')); h.trace=[]; await h.store.cancelBatch(f.actor,input); assert.ok(!h.trace.some(s=>s.startsWith('UPDATE'))); await assert.rejects(h.store.confirmBatch(f.actor,{id:b.id,digest:'a'.repeat(64),confirmationText:'unused',confirmed:true}),{message:'CLEANUP_BATCH_PREVIEW_NOT_READY'});});
test('Cleanup batch store: active and confirmed jobs cannot be cancelled',async()=>{const h=storeHarness(),r=await readyStore(h); h.state.jobs[0].status='preview_running'; h.state.jobs[0].claim_token=key(999); await assert.rejects(h.store.cancelBatch(r.actor,{id:r.input.id,confirmed:true}),{message:'CLEANUP_BATCH_CANCEL_NOT_SAFE'}); assert.equal(h.state.parent.data.state,'preview'); h.ready(); h.state.jobs[0].claim_token=null; await h.store.confirmBatch(r.actor,r.input); await assert.rejects(h.store.cancelBatch(r.actor,{id:r.input.id,confirmed:true}),{message:'CLEANUP_BATCH_ALREADY_CONFIRMED'});});
test('Cleanup batch store: disabled execution and invalid selections stop before connection acquisition',async()=>{const h=storeHarness(false),f=fixture(); await assert.rejects(h.store.previewBatch(f.actor,{requestId:f.requestId,targets:f.targets}),{message:'CLEANUP_BATCH_EXECUTOR_UNAVAILABLE'}); assert.equal(h.connections,0); const g=storeHarness(); await assert.rejects(g.store.previewBatch('system:worker',{requestId:f.requestId,targets:f.targets})); await assert.rejects(g.store.previewBatch(f.actor,{requestId:f.requestId,targets:[f.targets[0],f.targets[0]]})); await assert.rejects(g.store.getBatch(f.actor,{id:'0'})); assert.equal(g.connections,0);});
test('Cleanup batch store: public status hides internal evidence and never claims malformed success',async()=>{const h=storeHarness(),r=await readyStore(h); await h.store.confirmBatch(r.actor,r.input); for(const j of h.state.jobs) {j.status='succeeded';j.result_json={status:'succeeded',removed:1};} const valid=await h.store.getBatch(r.actor,{id:r.input.id}); assert.equal(valid.status,'succeeded'); const json=JSON.stringify(valid); for(const privateField of ['requested_by','databaseDigest','plan_json','claim_token']) assert.equal(json.includes(privateField),false); h.state.jobs[0].result_json.removed='not-a-count'; assert.equal((await h.store.getBatch(r.actor,{id:r.input.id})).status,'needs_review');});
