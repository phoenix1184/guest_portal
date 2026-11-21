import { readServerSource } from './server-source.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { registerAdminAuthGuard } from '../dist/admin-prod-src-auth-guard.js';
import { getRequestActor } from '../dist/admin-prod-src-actor.js';
import { adminI18n } from './i18n-test-globals.mjs';

// Exercise production security policies without importing the listening server or its DB.
// Changes to the source boundaries fail the suite instead of silently testing copied defaults.
const source = readServerSource('ts');
function position(marker) {
  const index = source.indexOf(marker);
  assert.ok(index >= 0, `Missing production marker: ${marker}`);
  assert.equal(source.indexOf(marker, index + marker.length), -1, `Ambiguous production marker: ${marker}`);
  return index;
}
function between(start, end) {
  const first = position(start); const last = position(end);
  assert.ok(last > first);
  return source.slice(first, last);
}
function statement(start) {
  const first = position(start);
  const end = source.indexOf('\n});', first);
  assert.ok(end > first);
  return source.slice(first, end + '\n});'.length);
}
function javascript(code) {
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
const noStoreMarker = 'app.addHook("onRequest", async (_request, reply) => {';
const pluginMarker = 'await app.register(fastifyHelmet, {';
const errorMarker = 'app.setErrorHandler((error, request, reply) => {';
const blocks = [
  [position('registerAdminAuthGuard(app);'), 'registerAdminAuthGuard(app);'],
  [position(pluginMarker), between(pluginMarker, 'app.addHook("onResponse"')],
  [position(noStoreMarker), statement(noStoreMarker)],
  [position(errorMarker), javascript(statement(errorMarker))]
].sort((a, b) => a[0] - b[0]);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const installSecurity = new AsyncFunction('app', 'fastifyHelmet', 'fastifyRateLimit', 'getRequestActor', 'registerAdminAuthGuard',
  javascript(between('function setNoStoreHeaders(', '// views: see admin-prod-src-views.ts')) + '\n' + blocks.map(block => block[1]).join('\n'));

const origin = 'https://admin.test.invalid';
const routes = [
  { method: 'POST', path: '/api/issue/:accessType', url: '/api/issue/day', maximum: 10 },
  { method: 'PATCH', path: '/api/history/:tokenId/host-guest-name', url: '/api/history/1/host-guest-name', maximum: 30 },
  { method: 'PATCH', path: '/api/registrations/:registrationId/name', url: '/api/registrations/1/name', maximum: 30 },
  { method: 'POST', path: '/api/registrations/:registrationId/access-revocation', url: '/api/registrations/1/access-revocation', maximum: 10 }
];
function productionLimit(path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp('"' + escaped + '",\\s*\\{ (?:bodyLimit: \\d+,\\s*)?config: \\{ rateLimit: \\{ max: (\\d+), timeWindow: "([^"]+)" \\} \\} \\}', 'g');
  const matches = [...source.matchAll(expression)];
  assert.equal(matches.length, 1, `Expected exactly one production limit for ${path}`);
  return { max: Number(matches[0][1]), timeWindow: matches[0][2] };
}
const writeHeaders = (actor = 'alice') => ({
  'x-authentik-username': actor, origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin'
});
async function withPortal(run) {
  const env = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-authentik-username',
    ADMIN_PUBLIC_ORIGIN: origin, ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const app = Fastify({ logger: false, trustProxy: false });
  const state = { hits: 0 };
  try {
    Object.assign(process.env, env);
    await installSecurity(app, helmet, rateLimit, getRequestActor, registerAdminAuthGuard);
    for (const route of routes) {
      const limit = productionLimit(route.path);
      assert.deepEqual(limit, { max: route.maximum, timeWindow: '1 minute' });
      app.route({ method: route.method, url: route.path, config: { rateLimit: limit },
        handler: async () => { state.hits += 1; return { ok: true }; } });
    }
    app.get('/', async (_request, reply) => reply.type('text/html').send('<script src="/admin.js"></script>'));
    app.get('/healthz', async () => ({ ok: true }));
    app.get('/probe-error', async () => { throw new Error('PRIVATE_HTTP_TEST_ERROR'); });
    await run(app, state);
  } finally {
    await app.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
function write(app, route, actor = 'alice', peer = '192.0.2.10') {
  return app.inject({ method: route.method, url: route.url, headers: writeHeaders(actor), payload: '{}', remoteAddress: peer });
}
function securityHeaders(reply) {
  assert.match(String(reply.headers['cache-control'] ?? ''), /no-store/);
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.equal(reply.headers['x-frame-options'], 'DENY');
  assert.equal(reply.headers['referrer-policy'], 'no-referrer');
  const csp = String(reply.headers['content-security-policy'] ?? '');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
}

for (const route of routes) {
  test(`Admin HTTP rate limit: ${route.method} ${route.path} blocks before the protected action`, async () => {
    await withPortal(async (app, state) => {
      for (let index = 0; index < route.maximum; index += 1) {
        const reply = await write(app, route);
        assert.equal(reply.statusCode, 200, reply.body);
      }
      const denied = await write(app, route);
      assert.equal(denied.statusCode, 429, denied.body);
      assert.ok(Number(denied.headers['retry-after']) > 0);
      assert.equal(state.hits, route.maximum);
      securityHeaders(denied);
    });
  });
}

test('Admin HTTP rate limit: actor budgets are separate and changing source IP does not reset them', async () => {
  await withPortal(async (app, state) => {
    const route = routes[0];
    for (let index = 0; index < 20; index += 1) {
      const reply = await write(app, route, index % 2 ? 'bob' : 'alice', `192.0.2.${index + 1}`);
      assert.equal(reply.statusCode, 200, reply.body);
    }
    for (const actor of ['alice', 'bob']) assert.equal((await write(app, route, actor, '192.0.2.99')).statusCode, 429);
    assert.equal(state.hits, 20);
    assert.equal((await write(app, route, 'charlie')).statusCode, 200);
    assert.equal(state.hits, 21);
  });
});

test('Admin HTTP rate limit: rejected authentication neither invokes actions nor consumes the authenticated actor quota', async () => {
  await withPortal(async (app, state) => {
    const route = routes[0];
    for (let index = 0; index < 12; index += 1) {
      const headers = writeHeaders(); delete headers['x-authentik-username'];
      const reply = await app.inject({ method: route.method, url: route.url, headers, payload: '{}', remoteAddress: '192.0.2.10' });
      assert.equal(reply.statusCode, 401, reply.body);
    }
    assert.equal(state.hits, 0);
    for (let index = 0; index < route.maximum; index += 1) assert.equal((await write(app, route)).statusCode, 200);
    assert.equal((await write(app, route)).statusCode, 429);
    assert.equal(state.hits, route.maximum);
  });
});

test('Admin HTTP headers: success, health, authentication rejection, missing routes and errors retain security and no-store headers', async () => {
  await withPortal(async (app) => {
    for (const entry of [
      { url: '/', status: 200 }, { url: '/healthz', status: 200, anonymous: true },
      { url: '/', status: 401, anonymous: true },
      { url: '/', status: 403, peer: '203.0.113.10' },
      { url: '/missing-route', status: 404 }, { url: '/probe-error', status: 500 }
    ]) {
      const reply = await app.inject({ method: 'GET', url: entry.url, remoteAddress: entry.peer ?? '192.0.2.10',
        headers: entry.anonymous ? {} : { 'x-authentik-username': 'alice' } });
      assert.equal(reply.statusCode, entry.status, reply.body);
      assert.equal(reply.body.includes('PRIVATE_HTTP_TEST_ERROR'), false);
      securityHeaders(reply);
    }
  });
});

test('Admin HTTP Helmet: CSP allows scripts only from self and never uses nonces', async () => {
  await withPortal(async app => {
    const reply = await app.inject({ method: 'GET', url: '/', remoteAddress: '192.0.2.10', headers: { 'x-authentik-username': 'alice' } });
    assert.equal(reply.statusCode, 200, reply.body);
    const csp = String(reply.headers['content-security-policy']);
    assert.match(csp, /(?:^|;)\s*script-src 'self'(?:;|$)/);
    assert.doesNotMatch(csp, /nonce-/);
    securityHeaders(reply);
  });
});

test('Admin HTTP rate limit: read requests remain outside the mutation limits', async () => {
  await withPortal(async (app, state) => {
    for (let index = 0; index < 35; index += 1) {
      const reply = await app.inject({ method: 'GET', url: '/', remoteAddress: '192.0.2.10', headers: { 'x-authentik-username': 'alice' } });
      assert.equal(reply.statusCode, 200, reply.body);
    }
    assert.equal(state.hits, 0);
  });
});


const adminLogging = await import('../dist/admin-prod-src-logging.js');
const privateLogFixture = 'PRIVATE_ADMIN_LOG_FIXTURE';
function privateDatabaseError(code='57P01') {
  return Object.assign(new Error(privateLogFixture),{code,detail:privateLogFixture,query:privateLogFixture,client:{password:privateLogFixture}});
}
async function loggedAdmin(level) {
  const {LogController}=await import('fastify');
  const records=[],stream={write(line){records.push(JSON.parse(String(line)));}};
  const create=new Function('Fastify','LogController','process','serializeAdminError','adminLogLevel',
    javascript(between('let listenerStartLogged = false;','pool.on("error"'))+';return app;');
  const app=create(options=>Fastify({...options,logger:{...options.logger,stream}}),LogController,{env:{}},adminLogging.serializeAdminError,()=>adminLogging.adminLogLevel(level));
  new Function('app','getRequestActor','adminRequestTargets',javascript(between('app.addHook("onResponse"','app.addHook("onError"')))(app,()=>({subject:'fixture-admin'}),adminLogging.adminRequestTargets);
  new Function('app','adminRequestTargets','adminErrorCategory','adminDiagnosticCode',javascript(statement('app.addHook("onError"')))(app,adminLogging.adminRequestTargets,adminLogging.adminErrorCategory,adminLogging.adminDiagnosticCode);
  new Function('app',javascript(statement(errorMarker)))(app);
  return {app,records};
}
test('Admin logging: validated levels and numeric targets never echo invalid input',()=>{
  for(const level of ['fatal','error','warn','info','debug','trace','silent'])assert.equal(adminLogging.adminLogLevel(level),level);
  assert.equal(adminLogging.adminLogLevel(''),'info');assert.equal(adminLogging.adminLogLevel(' debug '),'debug');
  assert.throws(()=>adminLogging.adminLogLevel(privateLogFixture),error=>!error.message.includes(privateLogFixture));
  assert.deepEqual(adminLogging.adminRequestTargets({registrationId:'7',tokenId:'11'}),{registrationId:7,tokenId:11});
  for(const value of ['0','01','-1','2147483648',privateLogFixture])assert.deepEqual(adminLogging.adminRequestTargets({registrationId:value}),{});
  let reads=0;assert.deepEqual(adminLogging.adminRequestTargets({get registrationId(){reads++;throw new Error(privateLogFixture);}}),{});assert.equal(reads,0);
});
test('Admin logging: safe nested codes, cycles and hostile getters',()=>{
  assert.equal(adminLogging.adminErrorCategory({cause:privateDatabaseError('ENOTFOUND')}),'dependency_unavailable');
  assert.equal(adminLogging.adminDiagnosticCode({cause:privateDatabaseError('57P03')}),'57P03');
  assert.equal(adminLogging.adminErrorCategory(privateDatabaseError('23505')),'database_constraint');
  const cycle={code:privateLogFixture};cycle.cause=cycle;
  assert.equal(adminLogging.adminDiagnosticCode(cycle),'unclassified');assert.equal(JSON.stringify(adminLogging.serializeAdminError(cycle)).includes(privateLogFixture),false);
  const hostile={get code(){throw new Error(privateLogFixture);},get cause(){throw new Error(privateLogFixture);}};
  assert.equal(adminLogging.adminDiagnosticCode(hostile),'unclassified');
});
for(const level of ['debug','info','warn','error'])test('Admin logger: production serializers exclude raw errors and secrets at '+level,async()=>{
  const f=await loggedAdmin(level);
  try {
    f.app.log.error({event:'admin_logging_fixture',err:privateDatabaseError(),error:privateDatabaseError(),password:privateLogFixture,mikrotikPassword:privateLogFixture,token:privateLogFixture,otpCode:privateLogFixture,verificationToken:privateLogFixture},privateLogFixture);
    const record=f.records.find(r=>r.event==='admin_logging_fixture');assert.ok(record);assert.equal(record.err.errorCode,'57P01');assert.equal(record.err.reason,'dependency_unavailable');
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);assert.equal(record.pid,undefined);assert.equal(record.hostname,undefined);
    assert.equal(record.msg,'Guest portal admin log event');
  } finally {await f.app.close();}
});
for(const level of ['debug','info'])test('Admin HTTP logging: polling level, IDs, accepted state and private error handling at '+level,async()=>{
  const f=await loggedAdmin(level);
  try {
    f.app.get('/api/registrations/:registrationId/access-revocation',async()=>({ok:true}));
    f.app.post('/api/registrations/:registrationId/access-extension',async(_request,reply)=>reply.code(202).send({status:'pending'}));
    f.app.get('/probe-error',async()=>{throw privateDatabaseError();});
    assert.equal((await f.app.inject({url:'/api/registrations/7/access-revocation',headers:{authorization:privateLogFixture}})).statusCode,200);
    const polling=f.records.filter(r=>r.event==='guest_portal_admin_http_response');assert.equal(polling.length,0);
    assert.equal((await f.app.inject({method:'POST',url:'/api/registrations/7/access-extension',payload:{password:privateLogFixture}})).statusCode,202);
    const accepted=f.records.find(r=>r.event==='guest_portal_admin_http_response'&&r.statusCode===202);
    assert.equal(accepted.registrationId,7);assert.equal(accepted.outcome,'accepted');assert.equal(accepted.clientIp,undefined);assert.equal(accepted.peerIp,undefined);
    const failed=await f.app.inject({url:'/probe-error'});assert.equal(failed.statusCode,500);assert.equal(failed.body.includes(privateLogFixture),false);
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  } finally {await f.app.close();}
});
test('Admin pool logging: production error listener handles a simulated pool event without client dump',async()=>{
  const {EventEmitter}=await import('node:events');const pool=new EventEmitter(),f=await loggedAdmin('debug');
  try {
    new Function('pool','app','logAdminFailure',javascript(between('pool.on("error"',pluginMarker)))(pool,f.app,adminLogging.logAdminFailure);
    assert.equal(pool.listenerCount('error'),1);assert.doesNotThrow(()=>pool.emit('error',privateDatabaseError()));
    const record=f.records.find(r=>r.event==='admin_database_pool_error');assert.equal(record.errorCode,'57P01');assert.equal(record.phase,'idle_connection');
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  } finally {await f.app.close();}
});
test('Admin startup logging: rejected startup closes resources and emits only sanitized failure',async()=>{
  const f=await loggedAdmin('info'),state={};let appClosed=0,poolClosed=0;
  try {
    new Function('start','app','closeDatabase','process','logAdminFailure',javascript(statement('void start().catch(')))(
      async()=>{throw privateDatabaseError('ENOTFOUND');},{log:f.app.log,close:async()=>{appClosed++;}},async()=>{poolClosed++;},state,adminLogging.logAdminFailure);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.exitCode,1);assert.equal(appClosed,1);assert.equal(poolClosed,1);
    const record=f.records.find(r=>r.event==='admin_startup_failed');assert.equal(record.errorCode,'ENOTFOUND');assert.equal(record.reason,'dependency_unavailable');
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  } finally {await f.app.close();}
});
test('Admin logging: duplicate listener notices collapse and logger failures remain contained',async()=>{
  const f=await loggedAdmin('info');
  try {
    f.app.log.info('Server listening at http://127.0.0.1:3000');f.app.log.info('Server listening at http://192.0.2.1:3000');
    assert.equal(f.records.filter(r=>r.event==='admin_http_listener_started').length,1);
    assert.doesNotThrow(()=>adminLogging.logAdminFailure({error(){throw new Error(privateLogFixture);},debug(){throw new Error(privateLogFixture);}},'admin_database_pool_error',privateDatabaseError(),'idle_connection'));
  } finally {await f.app.close();}
});
for(const level of ['debug','info','warn','error'])test('Admin polling: repeated GET/HEAD stays silent and errors remain visible at '+level,async()=>{
  const f=await loggedAdmin(level),routes=[
    ['/api/lifecycle/:accessType','/api/lifecycle/day'],['/api/history','/api/history'],
    ['/api/history/:tokenId','/api/history/69'],['/api/registrations/:registrationId/access-revocation','/api/registrations/7/access-revocation'],
    ['/api/registrations/:registrationId/access-extension','/api/registrations/7/access-extension'],['/api/registrations/:registrationId/access-reactivation','/api/registrations/7/access-reactivation']
  ];let status=200;
  try{
    for(const [path]of routes)f.app.get(path,async(_request,reply)=>reply.code(status).send({status:'fixture'}));
    for(let index=0;index<3;index++)for(const method of ['GET','HEAD'])for(const [,url]of routes){
      assert.equal((await f.app.inject({method,url,headers:{authorization:privateLogFixture}})).statusCode,200);
    }
    assert.equal(f.records.length,0);
    for(const code of [404,500]){status=code;
      for(const method of ['GET','HEAD'])for(const [,url]of routes)assert.equal((await f.app.inject({method,url})).statusCode,code);
      const failures=f.records.filter(record=>record.event==='guest_portal_admin_http_response'&&record.statusCode===code);
      assert.equal(failures.length,code===404&&level==='error'?0:routes.length*2);
      assert.ok(failures.every(record=>record.level===(code===500?50:40)));
    }
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  }finally{await f.app.close();}
});

for (const level of ['debug','info','warn','error']) test('Admin health logging: successful GET/HEAD stays silent and failures remain visible at '+level, async()=>{
  const f=await loggedAdmin(level);
  let fail=false;
  try {
    f.app.get('/healthz',async()=>{if(fail)throw privateDatabaseError();return {status:'ok'};});
    for(let index=0;index<3;index++){
      for(const method of ['GET','HEAD']){
        const reply=await f.app.inject({method,url:'/healthz'});
        assert.equal(reply.statusCode,200,reply.body);
      }
    }
    assert.equal(f.records.filter(record=>record.route==='/healthz').length,0);
    fail=true;
    for(const method of ['GET','HEAD'])assert.equal((await f.app.inject({method,url:'/healthz'})).statusCode,500);
    const failures=f.records.filter(record=>record.event==='guest_portal_admin_http_response'&&record.route==='/healthz');
    assert.equal(failures.length,2);
    assert.ok(failures.every(record=>record.level===50&&record.statusCode===500&&record.outcome==='failed'));
    assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  } finally {await f.app.close();}
});

for(const level of ['debug','info'])test('Admin QR logging: guest name only at debug, raw token never logged at '+level,async()=>{
  const f=await loggedAdmin(level),guestName='GUEST_NAME_LOG_FIXTURE';
  try {
    const route=position('  "/api/issue/:accessType",'),start=source.lastIndexOf('app.post<',route),end=source.indexOf('\n  app.patch<',route);assert.ok(start>=0&&end>start);
    new Function('app','parseAccessType','parseOptionalHostGuestName','issueQr','config','QRCode','getRequestActor','escapeHtml',javascript(source.slice(start,end)))(
      f.app,()=> 'day',()=>({value:guestName}),async()=>({tokenId:11,rawToken:privateLogFixture,accessType:'day',accessDurationHours:24,displayLabel:'Day',hostGuestName:guestName,expiresAt:new Date(Date.now()+60000).toISOString()}),
      {qr:{publicBaseUrl:'https://portal.test.invalid'}},{toString:async()=>'<svg/>'},()=>({subject:'fixture-admin'}),value=>value);
    const reply=await f.app.inject({method:'POST',url:'/api/issue/day',payload:{hostGuestName:guestName},headers:{authorization:privateLogFixture}});assert.equal(reply.statusCode,200,reply.body);
    const issued=f.records.find(r=>r.event==='guest_portal_admin_qr_issued');assert.equal(issued.tokenId,11);assert.equal(issued.hostGuestName,undefined);assert.equal(issued.clientIp,undefined);
    assert.equal(f.records.some(r=>r.level===20&&r.hostGuestName===guestName),level==='debug');
    assert.equal(f.records.some(r=>r.level>=30&&JSON.stringify(r).includes(guestName)),false);assert.equal(JSON.stringify(f.records).includes(privateLogFixture),false);
  } finally {await f.app.close();}
});
