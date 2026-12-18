import { isSameOriginAdminAction } from '../dist/admin-prod-src-same-origin-action.js';
import { readServerSource } from './server-source.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { registerAdminAuthGuard } from '../dist/admin-prod-src-auth-guard.js';
import { authenticated, getRequestActor } from '../dist/admin-prod-src-actor.js';
import { registerGodmodeRoutes } from '../dist/admin-prod-src-godmode-routes.js';
import { createQueuedRouterReconciliation } from '../dist/admin-prod-src-router-reconciliation-live.js';
import { adminI18n } from './i18n-test-globals.mjs';

// Execute production blocks with isolated dependencies, never import the listening server.
const source = readServerSource('ts');
function position(marker) {
  const index = source.indexOf(marker);
  assert.ok(index >= 0, marker);
  assert.equal(source.indexOf(marker, index + marker.length), -1, marker);
  return index;
}
function between(first, last) {
  const a = position(first), b = position(last);
  assert.ok(b > a); return source.slice(a, b);
}
function statement(marker) {
  const a = position(marker), b = source.indexOf('\n});', a);
  assert.ok(b > a); return source.slice(a, b + 4);
}
const js = code => ts.transpileModule(code, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None
} }).outputText;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const installPlugins = new AsyncFunction('app', 'fastifyHelmet', 'fastifyRateLimit', 'getRequestActor',
  js(between('await app.register(fastifyHelmet, {', 'app.addHook("onResponse"')));
const installRoutes = new Function('authenticated', 'app', 'getRequestActor', 'liveRouterReconciliation', 'isSameOriginAdminAction',
  js(between('app.addHook("onClose"', 'app.get("/healthz"')) + ';return () => liveRouterReconciliation;');
const origin = 'https://admin.test.invalid';
const base = '/api/maintenance/router-reconciliation';
const peer = '192.0.2.10';
async function withPortal(run, options = {}) {
  const values = { ADMIN_LOGIN_USER: 'test', ADMIN_LOGIN_PASSWORD: 'test-fixture-not-a-real-password', ADMIN_AUTH_MODE: options.authMode ?? 'trusted-proxy',
    ADMIN_AUTH_USER_HEADER: 'x-forwarded-user', ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24', ADMIN_PUBLIC_ORIGIN: origin };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const app = Fastify({ logger: false, trustProxy: false });
  const state = { reads: 0, refreshes: 0, stops: 0, actors: [], status: { state: 'unknown', reason: 'not_checked',
    checkedAt: null, lastSuccessfulAt: null, checking: false, report: null, observations: null } };
  const live = options.disabled ? null : { warning: null, service: {
    async getStatus() { state.reads++; await options.onRead?.(); return structuredClone(state.status); },
    async refresh(actor) {
      state.refreshes++; state.actors.push(actor);
      if (options.queueFailure) throw new Error('PRIVATE_QUEUE_FAILURE');
      state.status.checkedAt = 123; state.status.checking = true;
      return structuredClone(state.status); },
    async stop() { state.stops++; await options.onStop?.(); }
  } };
  let serial = 0;
  try {
    await installPlugins(app, helmet, rateLimit, getRequestActor);
    const noStoreCode = between('function setNoStoreHeaders(', '// views: see admin-prod-src-views.ts') + statement('app.addHook("onRequest", async (_request, reply) => {');
    new Function('app', js(noStoreCode))(app);
    registerAdminAuthGuard(app);
    registerGodmodeRoutes(app, { credentials: { enabled: true,
      async verify(value) { return value === 'HTTP_FIXTURE_ONLY_PASSWORD'; } } });
    const current = installRoutes(authenticated, app, getRequestActor, live, isSameOriginAdminAction);
    new Function('app', js(statement('app.setErrorHandler((error, request, reply) => {')))(app);
    await app.ready();
    const cookies = new Map();
    async function cookieFor(actor) {
      if (options.locked || options.authMode === 'none' || !actor) return null;
      if (cookies.has(actor)) return cookies.get(actor);
      const reply = await app.inject({ method: 'POST', url: '/api/maintenance/godmode/unlock', remoteAddress: peer,
        headers: { 'x-forwarded-user': actor, origin, 'content-type': 'application/json',
          'x-guest-admin-action': 'godmode-unlock' }, payload: { password: 'HTTP_FIXTURE_ONLY_PASSWORD' } });
      assert.equal(reply.statusCode, 200, reply.body);
      const cookie = String(reply.headers['set-cookie']).split(';', 1)[0];
      cookies.set(actor, cookie); return cookie;
    }
    const get = async (changes = {}, remoteAddress = peer, method = 'GET') => {
      const headers = { 'x-forwarded-user': 'alice', ...changes };
      const cookie = await cookieFor(headers['x-forwarded-user']);
      if (cookie && !Object.hasOwn(headers, 'cookie')) headers.cookie = cookie;
      return app.inject({ method, url: base, remoteAddress, headers });
    };
    const post = async (payload = { confirmed: true }, changes = {}, remoteAddress = peer) => {
      const headers = { 'x-forwarded-user': 'fixture-' + ++serial, origin,
        'content-type': 'application/json', 'x-guest-admin-action': 'refresh-router-state', ...changes };
      for (const key of Object.keys(headers)) if (headers[key] === null) delete headers[key];
      const cookie = await cookieFor(headers['x-forwarded-user']);
      if (cookie && !Object.hasOwn(headers, 'cookie')) headers.cookie = cookie;
      return app.inject({ method: 'POST', url: base + '/refresh', remoteAddress, headers,
        payload: JSON.stringify(payload) });
    };
    await run({ app, state, get, post, current, cookieFor });
  } finally {
    try { await app.close(); }
    finally { for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    } }
  }
}
function secure(reply) {
  assert.match(String(reply.headers['cache-control']), /no-store/);
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.equal(reply.headers['x-frame-options'], 'DENY');
}

test('Router HTTP: GET and HEAD expose cached status without starting a refresh', async () => {
  await withPortal(async f => {
    for (const method of ['GET', 'HEAD']) {
      const reply = await f.get({}, peer, method);
      assert.equal(reply.statusCode, 200, reply.body); secure(reply);
      if (method === 'HEAD') assert.equal(reply.body, '');
      else assert.deepEqual(reply.json(), { enabled: true, warning: null, status: f.state.status });
    }
    assert.equal(f.state.reads, 2); assert.equal(f.state.refreshes, 0);
  });
});

test('Router HTTP: missing identities, untrusted peers and authentication mode none reject before service access', async () => {
  await withPortal(async f => {
    assert.equal((await f.get({ 'x-forwarded-user': '' })).statusCode, 401);
    assert.equal((await f.get({}, '203.0.113.10')).statusCode, 403);
    assert.equal((await f.get({ 'x-forwarded-for': peer }, '203.0.113.10')).statusCode, 403);
    assert.equal((await f.post({}, {}, '203.0.113.10')).statusCode, 403);
    assert.equal(f.state.reads, 0); assert.equal(f.state.refreshes, 0);
  });
  await withPortal(async f => {
    assert.equal((await f.get()).statusCode, 403);
    assert.equal((await f.post()).statusCode, 403);
    assert.equal(f.state.reads, 0); assert.equal(f.state.refreshes, 0);
  }, { authMode: 'none' });
});

test('Router HTTP: origin, JSON media type, fetch metadata and exact action header protect refresh', async () => {
  await withPortal(async f => {
    for (const [changes, code] of [[{ origin: null }, 403], [{ origin: 'https://foreign.test.invalid' }, 403],
      [{ 'sec-fetch-site': 'cross-site' }, 403], [{ 'content-type': 'text/plain' }, 415],
      [{ 'x-guest-admin-action': null }, 403], [{ 'x-guest-admin-action': 'revoke-access' }, 403]]) {
      const reply = await f.post({ confirmed: true }, changes);
      assert.equal(reply.statusCode, code, reply.body); secure(reply);
    }
    assert.equal(f.state.refreshes, 0);
  });
});

test('Router HTTP: only a single explicit confirmed=true field is accepted', async () => {
  await withPortal(async f => {
    for (const payload of [{}, null, [], true, { confirmed: false }, { confirmed: 'true' },
      { confirmed: true, url: 'http://untrusted.test.invalid/rest' }, { confirmed: true, sql: 'SELECT 1' }]) {
      const reply = await f.post(payload);
      assert.equal(reply.statusCode, 400, reply.body);
    }
    assert.equal(f.state.refreshes, 0);
  });
});

test('Router HTTP: confirmed request returns 202 and forwards the authenticated actor, without claiming a completed comparison', async () => {
  await withPortal(async f => {
    const reply = await f.post();
    assert.equal(reply.statusCode, 202, reply.body); secure(reply);
    assert.deepEqual(reply.json(), { enabled: true, warning: null, status: f.state.status });
    assert.equal(reply.json().status.reason, 'not_checked');
    assert.equal(reply.json().status.checking, true);
    assert.deepEqual(f.state.actors, ['fixture-1']);
    assert.equal(f.state.refreshes, 1);
    await f.get(); assert.equal(f.state.refreshes, 1);
  });
});

test('Router HTTP: disabled configuration is explicit and cannot be refreshed', async () => {
  await withPortal(async f => {
    assert.deepEqual((await f.get()).json(), { enabled: false, warning: null, status: null });
    const reply = await f.post(); assert.equal(reply.statusCode, 503, reply.body); secure(reply);
    assert.equal(f.state.refreshes, 0);
  }, { disabled: true });
});

test('Router HTTP: two refreshes per actor are allowed, changing IP cannot reset the budget, GET stays unthrottled', async () => {
  await withPortal(async f => {
    const actor = { 'x-forwarded-user': 'alice' };
    for (let index = 0; index < 2; index++) assert.equal((await f.post({ confirmed: true }, actor)).statusCode, 202);
    const denied = await f.post({ confirmed: true }, actor, '192.0.2.99');
    assert.equal(denied.statusCode, 429); assert.ok(Number(denied.headers['retry-after']) > 0); secure(denied);
    assert.equal((await f.post({ confirmed: true }, { 'x-forwarded-user': 'bob' })).statusCode, 202);
    for (let index = 0; index < 35; index++) assert.equal((await f.get()).statusCode, 200);
    assert.equal(f.state.refreshes, 3);
  });
});

test('Router HTTP: oversized and invalid JSON bodies never reach refresh or expose input in responses', async () => {
  await withPortal(async f => {
    const marker = 'PRIVATE_ROUTER_HTTP_BODY';
    const large = await f.post({ confirmed: true, extra: marker.repeat(100) });
    assert.ok(large.statusCode >= 400); assert.equal(large.body.includes(marker), false); secure(large);
    const malformed = await f.app.inject({ method: 'POST', url: base + '/refresh', remoteAddress: peer,
      headers: { 'x-forwarded-user': 'parse-fixture', origin, 'content-type': 'application/json',
        'x-guest-admin-action': 'refresh-router-state' }, payload: '{' + marker });
    assert.ok(malformed.statusCode >= 400); assert.equal(malformed.body.includes(marker), false);
    assert.equal(f.state.refreshes, 0);
  });
});

test('Router HTTP: close awaits service stop and clears the live reference', { timeout: 5000 }, async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await withPortal(async f => {
    let closed = false;
    const closing = f.app.close().then(() => { closed = true; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.state.stops, 1); assert.equal(closed, false); assert.ok(f.current());
    } finally { release(); }
    await closing; assert.equal(f.current(), null); assert.equal(f.state.stops, 1);
  }, { onStop: () => pending });
});

test('Router HTTP: normal admin identity without elevation cannot read or enqueue', async () => {
  await withPortal(async f => {
    for (const method of ['GET', 'HEAD']) assert.equal((await f.get({}, peer, method)).statusCode, 403);
    const reply = await f.post(); assert.equal(reply.statusCode, 403); secure(reply);
    assert.equal(f.state.reads, 0); assert.equal(f.state.refreshes, 0);
  }, { locked: true });
});

test('Router HTTP: another actor cannot reuse an elevation cookie', async () => {
  await withPortal(async f => {
    assert.equal((await f.get()).statusCode, 200);
    const reply = await f.get({ 'x-forwarded-user': 'bob', cookie: await f.cookieFor('alice') });
    assert.equal(reply.statusCode, 403); assert.equal(f.state.reads, 1);
  });
});

test('Router HTTP: queue failure returns 503 without exposing dependency errors or claiming acceptance', async () => {
  await withPortal(async f => {
    const reply = await f.post(); assert.equal(reply.statusCode, 503); secure(reply);
    assert.equal(reply.body.includes('PRIVATE_QUEUE_FAILURE'), false);
    assert.equal(reply.json().enabled, undefined); assert.equal(f.state.refreshes, 1);
  }, { queueFailure: true });
});

function queueFixture(job = null, fail = false) {
  const commands = []; const failures = [];
  const at = 1000000;
  const adapter = createQueuedRouterReconciliation({ now: () => at,
    onFailure: phase => failures.push(phase), pool: { async query(command) {
      commands.push(command);
      if (fail) throw new Error('PRIVATE_DATABASE_FAILURE');
      if (command.text.startsWith('INSERT')) {
        job ??= { status: 'pending', requested_ms: at, successful_ms: null };
        return { rows: [], rowCount: 1 };
      }
      return { rows: job ? [job] : [] };
    } } });
  return { adapter, commands, failures, at };
}
function completedJob(changes = {}) {
  return { status: 'succeeded', requested_ms: 999999, successful_ms: 1000000, transport_warning: null,
    result_json: { state: 'differences', checkedAt: 1000000,
      report: { rows: [], orphans: [] }, observations: [] }, ...changes };
}

test('Router queue: construction is idle, status reads never insert and requests bind UUID plus actor', async () => {
  const f = queueFixture(); assert.equal(f.commands.length, 0);
  assert.equal((await f.adapter.service.getStatus()).reason, 'not_checked');
  assert.ok(f.commands.every(command => command.text.startsWith('SELECT')));
  const status = await f.adapter.service.refresh('alice');
  assert.equal(status.checking, true); assert.equal(status.report, null);
  const insert = f.commands.find(command => command.text.startsWith('INSERT'));
  assert.match(insert.text, /ON CONFLICT DO NOTHING/);
  assert.match(insert.values[0], /^[a-f0-9-]{36}$/i); assert.equal(insert.values[1], 'alice');
  assert.ok(f.commands.every(command => command.query_timeout === 12000));
  assert.ok(f.commands.every(command => !/DELETE|UPDATE|guest_access_operations/i.test(command.text)));
});

test('Router queue: invalid actors never access the database', async () => {
  const f = queueFixture();
  for (const actor of [undefined, null, '', ' ', 'x'.repeat(257)]) {
    await assert.rejects(f.adapter.service.refresh(actor), /RECONCILIATION_ACTOR_INVALID/);
  }
  assert.equal(f.commands.length, 0);
});

test('Router queue: active and failed jobs do not expose a previous successful report', async () => {
  for (const status of ['pending', 'running', 'failed']) {
    const f = queueFixture(completedJob({ status, error_code: 'ROUTER_UNAVAILABLE' }));
    const result = await f.adapter.service.getStatus();
    assert.equal(result.state, 'unknown'); assert.equal(result.report, null);
    assert.equal(result.checking, status !== 'failed');
    assert.equal(result.lastSuccessfulAt, 1000000);
    if (status === 'failed') assert.equal(result.reason, 'router_unavailable');
  }
});

test('Router queue: HTTP warnings stay out of responses, TLS warnings remain explicit and reports are cloned', async () => {
  const job = completedJob({ transport_warning: 'HTTP_UNENCRYPTED' });
  const f = queueFixture(job); const status = await f.adapter.service.getStatus();
  assert.equal(status.state, 'differences'); assert.equal(f.adapter.warning, null);
  await f.adapter.service.getStatus(); assert.equal(f.adapter.warning, null);
  const tls = queueFixture(completedJob({ transport_warning: 'TLS_INSECURE' }));
  assert.equal((await tls.adapter.service.getStatus()).state, 'differences');
  assert.match(tls.adapter.warning, /Zertifikatsprüfung/);
  assert.ok(f.commands.every(command => command.text.startsWith('SELECT')));
  status.report.rows.push({ fixture: true }); assert.equal(job.result_json.report.rows.length, 0);
  for (const checkedAt of [0, 'invalid']) {
    const g = queueFixture(completedJob({ result_json: { ...job.result_json, checkedAt } }));
    const result = await g.adapter.service.getStatus();
    assert.equal(result.report, null); assert.ok(['stale', 'unknown'].includes(result.state));
  }
});

test('Router queue: dependency failures are sanitized and never trigger router fallback', async () => {
  const f = queueFixture(null, true);
  assert.equal((await f.adapter.service.getStatus()).reason, 'database_unavailable');
  await assert.rejects(f.adapter.service.refresh('alice'), /RECONCILIATION_QUEUE_UNAVAILABLE/);
  assert.deepEqual(f.failures, ['database', 'database']);
  assert.equal(f.commands.length, 2);
});

const forceRequestId='abcdef12-1111-4111-8111-111111111111';
function forceStoreFixture(status='needs_review') {
  const jsonb=value=>Array.isArray(value)?value.map(jsonb):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,jsonb(value[key])])):value;
  const state={at:1000000,jobs:[],approvals:[],commands:[],connections:0,jobWrites:0,fail:null};
  state.jobs=[1,2].map((registrationId,index)=>({id:String(21+index),actor_id:'original-admin',target_id:String(registrationId),action:'router_maintenance_confirmed',metadata_json:jsonb({schemaVersion:1,state:status,claimFingerprint:'a'.repeat(64),leaseUntil:1120000,plan:{actor:'original-admin',registrationId,action:'restore_router',digest:'b'.repeat(64)},result:{routerChanged:null,databaseChanged:null}})}));
  const pool={async connect(){state.connections++;let backup,updates=0;return {async query(command){
    const sql=typeof command==='string'?command:command.text,values=command.values??[];state.commands.push({text:sql,values:structuredClone(values)});
    const rows=value=>({rows:structuredClone(value),rowCount:value.length});
    if(sql==='BEGIN'){backup=structuredClone({jobs:state.jobs,approvals:state.approvals});return rows([]);}
    if(sql.startsWith('SET LOCAL'))return rows([]);
    if(sql==='ROLLBACK'){if(backup){state.jobs=backup.jobs;state.approvals=backup.approvals;}return rows([]);}
    if(sql==='COMMIT'){if(state.fail==='commit')throw new Error('PRIVATE_FORCE_FAILURE');return rows([]);}
    if(sql.startsWith('SELECT pg_try_advisory_xact_lock'))return rows([{locked:true}]);
    if(sql.startsWith('SELECT id::text,action,metadata_json'))return rows(state.approvals.filter(row=>row.actor_id===values[0]&&(sql.includes('id=$2::bigint')?row.id===values[1]:row.metadata_json.requestId===values[1])).slice(-1).map(row=>({...row,metadata_json:jsonb(row.metadata_json)})));
    if(sql.startsWith('SELECT id::text,actor_id,target_id,metadata_json'))return rows(state.jobs.filter(row=>values[0].includes(row.target_id)&&['execution_pending','executing','needs_review'].includes(row.metadata_json.state)).sort((a,b)=>Number(a.id)-Number(b.id)).slice(0,1001).map(row=>({...row,metadata_json:jsonb(row.metadata_json)})));
    if(sql.startsWith('INSERT INTO public.admin_audit_log')){const row={id:String(100+state.approvals.length),actor_id:values[0],action:values[1],metadata_json:jsonb(JSON.parse(values[3]))};state.approvals.push(row);return rows([{id:row.id}]);}
    if(sql.startsWith('UPDATE public.admin_audit_log SET metadata_json=metadata_json||')){
      if(++updates===2&&state.fail==='second-update')throw new Error('PRIVATE_FORCE_FAILURE');
      const row=state.jobs.find(row=>row.id===values[0]&&row.target_id===String(values[1])&&row.metadata_json.state===values[2]);if(!row)return rows([]);
      row.metadata_json=jsonb({...row.metadata_json,state:'cancelled',claimFingerprint:null,leaseUntil:null,completedAt:values[3],forceRelease:{approvalId:values[4],actor:values[5],previousState:values[2],originalOutcome:'unresolved'}});state.jobWrites++;return rows([{id:row.id}]);
    }
    if(sql.startsWith('UPDATE public.admin_audit_log SET action=$3')){
      if(state.fail==='receipt')throw new Error('PRIVATE_FORCE_FAILURE');const row=state.approvals.find(row=>row.id===values[0]&&row.actor_id===values[1]&&row.action===values[4]);if(!row)return rows([]);row.action=values[2];row.metadata_json=jsonb(JSON.parse(values[3]));return rows([{id:row.id}]);
    }
    throw new Error('Unexpected force-release SQL: '+sql);
  },release(){}};}};
  return {state,pool,async store(enabled=true){const {createRouterMaintenanceStore}=await import('../dist/admin-prod-src-router-maintenance-store.js');return createRouterMaintenanceStore({pool,forceReleaseEnabled:enabled,now:()=>state.at});}};
}
const forceConfirmation=preview=>({id:preview.id,digest:preview.digest,confirmationText:preview.confirmationText,confirmed:true});
for(const status of ['execution_pending','executing','needs_review'])test('Force release store: explicit atomic release, JSONB stability, claim withdrawal and replay / '+status,async()=>{
  const f=forceStoreFixture(status),store=await f.store(),before=structuredClone(f.state.jobs);
  const preview=await store.forceRelease.preview('force-admin',{requestId:forceRequestId.toUpperCase(),registrationIds:[2,1]});
  assert.deepEqual(preview.registrationIds,[1,2]);assert.equal(preview.items.length,2);assert.equal(preview.canConfirm,true);assert.deepEqual(f.state.jobs,before);
  const repeated=await store.forceRelease.preview('force-admin',{requestId:forceRequestId,registrationIds:[1,2]});assert.equal(repeated.id,preview.id);assert.equal(f.state.approvals.length,1);
  const at=f.state.commands.length,read=await store.forceRelease.get('force-admin',preview.id);read.items[0].status='changed';
  assert.ok(f.state.commands.slice(at).every(c=>!/^(INSERT|UPDATE|DELETE|TRUNCATE)/.test(c.text)));assert.equal((await store.forceRelease.get('force-admin',preview.id)).items[0].status,status);
  assert.equal(await store.forceRelease.get('other-admin',preview.id),null);
  const result=await store.forceRelease.confirm('force-admin',forceConfirmation(preview));assert.equal(result.status,'released');assert.equal(result.originalSuccessClaimed,false);
  for(let index=0;index<2;index++){const row=f.state.jobs[index];assert.equal(row.metadata_json.state,'cancelled');assert.equal(row.metadata_json.claimFingerprint,null);assert.equal(row.metadata_json.leaseUntil,null);assert.equal(row.actor_id,'original-admin');assert.deepEqual(row.metadata_json.plan,before[index].metadata_json.plan);assert.deepEqual(row.metadata_json.result,before[index].metadata_json.result);assert.equal(row.metadata_json.forceRelease.previousState,status);assert.equal(row.metadata_json.forceRelease.originalOutcome,'unresolved');}
  const fresh=structuredClone(before[0]);fresh.id='99';f.state.jobs.push(fresh);const writes=f.state.jobWrites;f.state.at+=130000;
  assert.equal((await store.forceRelease.confirm('force-admin',forceConfirmation(preview))).status,'released');assert.equal(f.state.jobWrites,writes);assert.equal(f.state.jobs.at(-1).metadata_json.state,status);
  assert.ok(f.state.commands.every(c=>!/(INSERT INTO|UPDATE|DELETE FROM|TRUNCATE) public\.(registrations|hotspot_logins|registration_devices|router_cleanup_jobs)/.test(c.text)));
});
for(const failure of ['second-update','receipt','commit'])test('Force release store: entire selection and receipt roll back / '+failure,async()=>{
  const f=forceStoreFixture(),store=await f.store(),preview=await store.forceRelease.preview('force-admin',{requestId:forceRequestId,registrationIds:[1,2]});
  const before=structuredClone({jobs:f.state.jobs,approvals:f.state.approvals});f.state.fail=failure;
  await assert.rejects(store.forceRelease.confirm('force-admin',forceConfirmation(preview)),/PRIVATE_FORCE_FAILURE/);
  assert.deepEqual(f.state.jobs,before.jobs);assert.deepEqual(f.state.approvals,before.approvals);assert.equal(f.state.commands.at(-1).text,'ROLLBACK');
});
for(const kind of ['digest','text','consent','actor','expired','changed','new-blocker','disabled'])test('Force release store: rejects invalid or changed approval without partial release / '+kind,async()=>{
  const f=forceStoreFixture(),store=await f.store(),preview=await store.forceRelease.preview('force-admin',{requestId:forceRequestId,registrationIds:[1,2]}),body=forceConfirmation(preview);
  if(kind==='digest')body.digest='0'.repeat(64);if(kind==='text')body.confirmationText+=' changed';if(kind==='consent')body.confirmed=false;if(kind==='expired')f.state.at=preview.expiresAt;
  if(kind==='changed')f.state.jobs[0].metadata_json.state='executing';if(kind==='new-blocker'){const row=structuredClone(f.state.jobs[0]);row.id='99';f.state.jobs.push(row);}
  const before=structuredClone(f.state.jobs),selected=kind==='disabled'?await f.store(false):store;
  await assert.rejects(selected.forceRelease.confirm(kind==='actor'?'other-admin':'force-admin',body),/FORCE_RELEASE_/);assert.deepEqual(f.state.jobs,before);assert.equal(f.state.jobWrites,0);
});
test('Force release store: invalid empty, duplicate, mixed and excessive selections never acquire a connection',async()=>{
  const f=forceStoreFixture(),store=await f.store();for(const registrationIds of [[],[1,1],[0],['1'],Array.from({length:26},(_,i)=>i+1)])await assert.rejects(store.forceRelease.preview('force-admin',{requestId:forceRequestId,registrationIds}),/FORCE_RELEASE_SELECTION_INVALID/);assert.equal(f.state.connections,0);
});
async function withForceHttp(run,options={}) {
  const values={ADMIN_AUTH_MODE:'trusted-proxy',ADMIN_AUTH_USER_HEADER:'x-forwarded-user',ADMIN_TRUSTED_PROXY_CIDRS:'192.0.2.0/24',ADMIN_PUBLIC_ORIGIN:origin},saved=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));Object.assign(process.env,values);
  const f=forceStoreFixture(),app=Fastify({logger:false,trustProxy:false});
  try{
    await app.register(rateLimit,{global:false});const {registerRouterMaintenanceRoutes}=await import('../dist/admin-prod-src-router-maintenance-routes.js');
    registerRouterMaintenanceRoutes(app,{pool:f.pool,authorize:()=>options.authorized!==false,forceReleaseEnabled:options.enabled!==false,executionEnabled:false,now:()=>f.state.at});await app.ready();
    const url='/api/maintenance/router-maintenance/force-release';
    async function request(phase,body,changes={},remoteAddress=peer,method='POST'){
      const headers={'x-forwarded-user':'force-admin',origin,'content-type':'application/json','x-guest-admin-action':phase+'-router-maintenance-force-release',...changes};for(const key of Object.keys(headers))if(headers[key]===null)delete headers[key];
      return app.inject({method,url:method==='GET'||method==='HEAD'?url+'?id='+body.id:url+'/'+phase,remoteAddress,headers,...(method==='GET'||method==='HEAD'?{}:{payload:JSON.stringify(body)})});
    }
    await run({...f,app,request});
  }finally{await app.close();for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
}
test('Force release HTTP: preview, GET and HEAD never release; exact confirmation releases once even with normal execution disabled',async()=>withForceHttp(async f=>{
  const response=await f.request('preview',{requestId:forceRequestId,registrationIds:[1,2]});assert.equal(response.statusCode,200,response.body);assert.match(response.headers['cache-control'],/no-store/);const preview=response.json().release;assert.equal(f.state.jobWrites,0);
  const at=f.state.commands.length;for(const method of ['GET','HEAD']){const read=await f.request('status',{id:preview.id},{},peer,method);assert.equal(read.statusCode,200,read.body);if(method==='HEAD')assert.equal(read.body,'');}
  assert.ok(f.state.commands.slice(at).every(c=>!/^(INSERT|UPDATE|DELETE|TRUNCATE)/.test(c.text)));
  for(let i=0;i<2;i++){const done=await f.request('confirm',forceConfirmation(preview));assert.equal(done.statusCode,200,done.body);assert.equal(done.json().release.status,'released');assert.equal(done.json().release.originalSuccessClaimed,false);}assert.equal(f.state.jobWrites,2);
}));
for(const [headers,expected]of [[{origin:null},403],[{origin:'https://foreign.test.invalid'},403],[{'sec-fetch-site':'cross-site'},403],[{'x-guest-admin-action':'confirm-router-maintenance-batch'},403],[{'content-type':'text/plain'},415]])test('Force release HTTP: write boundaries stop before SQL / '+JSON.stringify(headers),async()=>withForceHttp(async f=>{
  const response=await f.request('preview',{requestId:forceRequestId,registrationIds:[1]},headers);assert.equal(response.statusCode,expected,response.body);assert.equal(f.state.connections,0);
}));
for(const options of [{authorized:false},{enabled:false}])test('Force release HTTP: missing elevation or disabled feature stops before SQL / '+JSON.stringify(options),async()=>withForceHttp(async f=>{
  const reply=await f.request('preview',{requestId:forceRequestId,registrationIds:[1]});assert.equal(reply.statusCode,options.authorized===false?403:503,reply.body);assert.equal(f.state.connections,0);
},options));
test('Force release HTTP: untrusted peer, extra authority fields and missing consent cannot release',async()=>withForceHttp(async f=>{
  assert.equal((await f.request('preview',{requestId:forceRequestId,registrationIds:[1]},{},'203.0.113.10')).statusCode,403);
  assert.equal((await f.request('preview',{requestId:forceRequestId,registrationIds:[1],actor:'impersonated-admin'})).statusCode,400);
  assert.equal((await f.request('confirm',{id:'100',digest:'a'.repeat(64),confirmationText:'fixture',confirmed:false})).statusCode,400);assert.equal(f.state.connections,0);
}));
test('Force release HTTP: sanitized persistence failure does not report success and rolls back',async()=>withForceHttp(async f=>{
  const preview=(await f.request('preview',{requestId:forceRequestId,registrationIds:[1,2]})).json().release,before=structuredClone(f.state.jobs);f.state.fail='receipt';
  const failed=await f.request('confirm',forceConfirmation(preview));assert.equal(failed.statusCode,503,failed.body);assert.doesNotMatch(failed.body,/PRIVATE_FORCE_FAILURE/);assert.equal(failed.json().release,undefined);assert.deepEqual(f.state.jobs,before);
}));

test('Router startup: boundary validation precedes factory and listener; failures prevent later phases and no timer starts', async () => {
  const startCode = js(between('async function start(): Promise<void> {', 'async function shutdown('));
  assert.equal(source.slice(position('void start().catch(')).includes('createQueuedRouterReconciliation'), false);
  assert.equal(source.split('liveRouterReconciliation = createQueuedRouterReconciliation(').length - 1, 1);
  for (const failure of [null, 'boundary', 'factory']) {
    const events = [];
    const marker = new Error('PRIVATE_STARTUP_FIXTURE');
    const make = new Function('assertGuestDatabaseBoundary', 'createQueuedRouterReconciliation', 'pool', 'app', 'config', 'adminLogLevel', 'APP_VERSION',
      'let liveRouterReconciliation=null;' + startCode + ';return start;');
    const start = make(async () => { events.push('boundary'); if (failure === 'boundary') throw marker; },
      () => { events.push('factory'); if (failure === 'factory') throw marker;
        return { warning: null, service: { start() { events.push('timer'); } } }; }, {},
      { async listen() { events.push('listen'); }, log: { info() { events.push('info'); }, warn() { events.push('warning'); } } },
      { host: '127.0.0.1', port: 0 }, () => 'info', 'test');
    if (failure) await assert.rejects(start, error => error === marker); else await start();
    assert.deepEqual(events, failure === 'boundary' ? ['boundary'] : failure === 'factory'
      ? ['boundary', 'factory'] : ['boundary', 'factory', 'listen', 'info']);
  }
});
