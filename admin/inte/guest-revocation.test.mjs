import { readServerSource } from './server-source.mjs';
import test from 'node:test';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';

import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { Script } from 'node:vm';
import './admin-details-ui.test.mjs';
import { adminI18n } from './i18n-test-globals.mjs';

const appTestFiles = new Set([
  'prod-src-lib-access-extension-worker.ts',
  'prod-src-lib-expiry-cleanup.ts',
  'prod-src-lib-access-reactivation-worker.ts'
]);
function appTestSource(filename) {
  assert.ok(appTestFiles.has(filename), 'Unexpected cross-service test source');
  const source = new URL('../../app/prod/src/lib/' + filename, import.meta.url);
  // Shared workspace tests use current source; isolated builds use actual App image artifacts.
  // Missing artifacts must fail readFile, never turn an unexecuted test into a pass or skip.
  return existsSync(source) ? source : new URL('./app-worker-sources/' + filename.replace(/\.ts$/, '.js'), import.meta.url);
}

async function dashboardBrowserCode() {
  const source = await readServerSource('js');
  const start = source.indexOf('function dashboardHtml(');
  const end = source.indexOf('\n// views-end', start);
  assert.ok(start >= 0 && end > start, 'Dashboard renderer boundaries must be found');
  const render = new Function('config', 'process', 'escapeHtml', 'guestPanelHtml', 'historyPanelHtml', source.slice(start, end) + '\nreturn dashboardBrowserScript();');
  return render({ qr: { autoRefreshSeconds: 5 } }, { env: {} }, value => value, () => '', () => '');
}

test('Admin dashboard: generated browser JavaScript parses before deployment', async () => {
  const code = await dashboardBrowserCode();
  assert.doesNotThrow(() => new Script(code, { filename: 'admin-dashboard-browser.js' }));
});

test('Admin dashboard: SMS refresh follows current initialization and existence check', async () => {
  const code = await dashboardBrowserCode();
  assert.match(code, /const current = items\.find[^\n]*;\s*if \(current\) \{\s*renderSmsChallenge\(panel, current\);/);
  assert.equal(code.includes('setDetailField(\n      renderSmsChallenge'), false);
});

async function loadIsolatedAdminModule(filename, dependencies, names) {
  const source = await readFile(new URL('../dist/' + filename, import.meta.url), 'utf8');
  const isolated = source.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
  return new Function(...Object.keys(dependencies), isolated + '\nreturn {' + names.join(',') + '};')(...Object.values(dependencies));
}

test('SMS admin API: maps challenge metadata and code expiry without changing QR/email mapping', async () => {
  const { mapUnifiedRow } = await loadIsolatedAdminModule('admin-prod-src-qr-service.js', { pool: {}, config: {}, historyQuery: '' }, ['mapUnifiedRow']);
  const expires = new Date(600000);
  const smsChallenge = { challengeId: randomUUID(), deviceId: 2, status: 'locked', dispatchStatus: 'accepted', expiresAt: expires.toISOString(), attemptsRemaining: 0, purpose: 'initial_registration' };
  const row = { history_id: 'reg-7', token_id: null, effective_registration_id: 7, registration_method: 'sms', effective_full_name: 'Testgast', effective_email: null, effective_phone: '+41790000000', access_type: 'day', access_duration_hours: 24, created_at: new Date(0), expires_at: null, effective_confirmation_expires_at: expires, effective_access_expires_at: null, effective_token_status: 'failed', sms_challenge: smsChallenge };
  const result = mapUnifiedRow(row);
  assert.equal(result.method, 'sms');
  assert.equal(result.tokenExpiresAt, expires.toISOString());
  assert.equal(result.tokenStatus, 'failed');
  assert.deepEqual(result.smsChallenge, smsChallenge);
  assert.equal(result.smsChallenge.attemptsRemaining, 0);
  for (const method of ['email', 'qr']) {
    const mapped = mapUnifiedRow({ ...row, registration_method: method, expires_at: expires });
    assert.equal(mapped.smsChallenge, null);
    assert.equal(mapped.tokenExpiresAt, expires.toISOString());
  }
});

test('SMS admin API: combines method, status, access type and phone filters with bounded parameterized queries', async () => {
  const calls = [];
  const pool = { async query(sql, values) { calls.push({ sql, values }); return { rows: [] }; } };
  const { listQrLifecycle } = await loadIsolatedAdminModule('admin-prod-src-qr-service.js', { pool, config: {}, historyQuery: 'WITH history AS (SELECT 1)' }, ['listQrLifecycle']);
  assert.deepEqual(await listQrLifecycle({ method: 'sms', status: 'failed', accessType: 'day', query: '+41790000000', limit: 999 }), []);
  assert.deepEqual(calls[0].values, ['day', 'failed', 'sms', '%+41790000000%', 250]);
  assert.match(calls[0].sql, /registration_method = \$3/);
  assert.match(calls[0].sql, /effective_token_status = \$2/);
  assert.match(calls[0].sql, /COALESCE\(phone, ''\) ILIKE \$4/);
  assert.equal(calls[0].sql.includes('+41790000000'), false);
});

for (const mode of ['initial', 'retry', 'deletion-upgrade']) {
  test('SMS admin revocation: cancels pending codes transactionally on ' + mode, async () => {
    const calls = [];
    let released = false;
    const previous = mode === 'initial' ? null : randomUUID();
    const client = { async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes('SELECT id, access_revocation_operation_id')) return { rowCount: 1, rows: [{ id: 7, access_revocation_operation_id: previous }] };
      return { rowCount: 0, rows: [] };
    }, release() { released = true; } };
    const pool = { async connect() { return client; }, async query() { return { rows: [{ registration_id: 7 }] }; } };
    const { requestGuestAccessRevocation } = await loadIsolatedAdminModule('admin-prod-src-guest-access-operations.js', { pool, randomUUID }, ['requestGuestAccessRevocation']);
    await requestGuestAccessRevocation(7, 'sms-admin-test', randomUUID(), mode === 'retry', mode === 'deletion-upgrade');
    const smsIndex = calls.findIndex(call => call.sql.includes('UPDATE public.sms_otp_challenges'));
    assert.ok(smsIndex > 0);
    assert.match(calls[smsIndex].sql, /SET status='cancelled'/);
    assert.match(calls[smsIndex].sql, /WHERE registration_id=\$1 AND status='pending'/);
    assert.deepEqual(calls[smsIndex].values, [7]);
    assert.ok(calls.findIndex(call => call.sql === 'COMMIT') > smsIndex);
    assert.equal(calls.some(call => call.sql === 'ROLLBACK'), false);
    assert.equal(released, true);
  });
}

// Audit entry follows the locked operation; the connection is released before the read-back.
for (const [label, operationType, resetRows, deleteGuest, expected] of [
  ['retry of a deletion', 'delete_guest', 1, false, 'guest_deletion_requested'],
  ['retry of a revocation that was reset', 'revoke_access', 1, false, 'guest_access_revocation_retry_requested'],
  ['retry that changed nothing', 'revoke_access', 0, false, 'guest_access_revocation_requested'],
  ['upgrade to deletion', 'revoke_access', 0, true, 'guest_deletion_requested']
]) {
  test('Admin revocation audit: ' + label + ' is logged as ' + expected, async () => {
    const events = [];
    const previous = randomUUID();
    const client = { async query(sql, values) {
      events.push(sql.startsWith('COMMIT') ? 'COMMIT' : 'q');
      if (sql.includes('SELECT id, access_revocation_operation_id')) return { rowCount: 1, rows: [{ id: 7, access_revocation_operation_id: previous }] };
      if (sql.includes('SELECT operation_type FROM public.guest_access_operations')) return { rowCount: 1, rows: [{ operation_type: operationType }] };
      if (sql.includes("status IN ('needs_review','retry_pending')")) return { rowCount: resetRows, rows: [] };
      if (sql.includes('INSERT INTO public.admin_audit_log')) client.action = values[1];
      return { rowCount: 0, rows: [] };
    }, release() { events.push('RELEASE'); } };
    const pool = { async connect() { return client; }, async query() { events.push('READBACK'); return { rows: [{ registration_id: 7 }] }; } };
    const { requestGuestAccessRevocation } = await loadIsolatedAdminModule('admin-prod-src-guest-access-operations.js', { pool, randomUUID }, ['requestGuestAccessRevocation']);
    await requestGuestAccessRevocation(7, 'audit-test', randomUUID(), !deleteGuest, deleteGuest);
    assert.equal(client.action, expected);
    // Connection first, read-back second: otherwise a busy pool times out after the commit.
    assert.ok(events.indexOf('RELEASE') < events.indexOf('READBACK'));
    assert.equal(events.filter(e => e === 'RELEASE').length, 1);
  });
}

// Router revocation itself is tested on the only implementation in use (app worker):
// app/inte/src/lib/inte-src-lib-guest-revocation.test.ts

function extensionFixture(options = {}) {
  const calls = [], expires = new Date(Date.now() + 86400000);
  const login = { id: 11, device_id: 2, mikrotik_username: 'guest-7-2-abcdef12', mikrotik_user_id: '*1', ends_at: expires, ...options.login };
  const registration = { id: 7, status: 'verified', access_revoked_at: null, deadline: expires, ...options.registration };
  const client = { async query(sql, values) {
    calls.push({ sql, values });
    if (sql.includes('SELECT r.id,r.status,r.access_revoked_at')) return { rowCount: 1, rows: [registration] };
    if (sql.includes('WHERE requested_by=$1 AND idempotency_key=$2')) return { rowCount: options.reused ? 1 : 0, rows: options.reused ? [options.reused] : [] };
    if (sql.includes("status IN ('pending','retry_pending','needs_review')")) return { rowCount: options.open ? 1 : 0, rows: [] };
    if (sql.includes('FROM public.guest_activation_operations')) return { rowCount: options.activating ? 1 : 0, rows: [] };
    if (sql.includes('FROM public.hotspot_logins WHERE')) return { rowCount: 1, rows: [login] };
    if (sql.includes('INSERT INTO public.guest_access_extensions')) return { rowCount: 1, rows: [{ id: values[0], status: 'pending', previous_expires_at: values[5], new_expires_at: new Date(expires.getTime() + values[4] * 3600000) }] };
    return { rowCount: 0, rows: [] };
  }, release() { calls.push({ sql: 'RELEASE' }); } };
  return { calls, expires, input: { registrationId: 7, actor: 'admin-test', idempotencyKey: randomUUID(), durationHours: 24, expectedExpiresAt: expires.toISOString() }, pool: { async connect() { return client; } } };
}
for (const duration of [24,120,240,360,480,600,720]) {
  test('Access extension: queues existing expiry plus ' + duration + ' hours', async () => {
    const f = extensionFixture();
    const { requestAccessExtension } = await loadIsolatedAdminModule('admin-prod-src-access-extension.js', { pool: f.pool, randomUUID }, ['requestAccessExtension']);
    const result = await requestAccessExtension({ ...f.input, durationHours: duration });
    assert.equal(result.new_expires_at.getTime(), f.expires.getTime() + duration * 3600000);
    assert.equal(f.calls.find(c => c.sql.includes('INSERT INTO public.guest_access_extension_targets')).values[6], duration);
    assert.equal(f.calls.some(c => /UPDATE public\.(registrations|hotspot_logins)/.test(c.sql)), false);
    assert.ok(f.calls.some(c => c.sql.includes('pg_advisory_xact_lock')));
    assert.equal(f.calls.at(-2).sql, 'COMMIT');
  });
}
for (const [label, options, input] of [
  ['revoked', { registration: { access_revoked_at: new Date() } }, {}],
  ['expired', { registration: { deadline: new Date(0) } }, {}],
  ['stale preview', {}, { expectedExpiresAt: new Date(0).toISOString() }],
  ['unsupported duration', {}, { durationHours: 48 }],
  ['open extension', { open: true }, {}], ['open activation', { activating: true }, {}],
  ['protected router account', { login: { mikrotik_user_id: '*0' } }, {}],
  ['foreign router account', { login: { mikrotik_username: 'guest-8-2-abcdef12' } }, {}]
]) {
  test('Access extension: rejects ' + label + ' before insertion', async () => {
    const f = extensionFixture(options);
    const { requestAccessExtension } = await loadIsolatedAdminModule('admin-prod-src-access-extension.js', { pool: f.pool, randomUUID }, ['requestAccessExtension']);
    await assert.rejects(requestAccessExtension({ ...f.input, ...input }));
    assert.equal(f.calls.some(c => c.sql.includes('INSERT INTO')), false);
    if (f.calls.length) assert.equal(f.calls.at(-2).sql, 'ROLLBACK');
  });
}
test('Access extension: idempotent replay never inserts another extension', async () => {
  const previous = new Date(Date.now() + 86400000), id = randomUUID();
  const f = extensionFixture({ reused: { id, registration_id: 7, duration_hours: 24, previous_expires_at: previous, status: 'pending' } });
  const { requestAccessExtension } = await loadIsolatedAdminModule('admin-prod-src-access-extension.js', { pool: f.pool, randomUUID }, ['requestAccessExtension']);
  assert.equal((await requestAccessExtension({ ...f.input, expectedExpiresAt: previous.toISOString() })).id, id);
  assert.equal(f.calls.some(c => c.sql.includes('INSERT INTO')), false);
});
test('Access extension UI: seven options, 24h default and navigation reset', async () => {
  const source = await readServerSource('js');
  const start = source.indexOf('function historyPanelHtml('), end = source.indexOf('function dashboardHtml(', start);
  const html = new Function(source.slice(start, end) + ';return historyPanelHtml();')();
  const section = html.match(/<section[^>]*data-access-extension[\s\S]*?<\/section>/)[0];
  assert.deepEqual([...section.matchAll(/<option value="(\d+)"/g)].map(m => Number(m[1])), [24,120,240,360,480,600,720]);
  assert.match(section, /value="24" selected/);
  const code = await dashboardBrowserCode();
  assert.match(code, /function showHistoryList\(\)[\s\S]*?revocationRegistrationId = null;\s*selectExtensionRegistration\(null\);/);
  assert.equal(code.includes('registerAccessExtensionRoutes(app)'), false);
});
test('Access extension worker: lost PATCH response uses the same stored limit on retry', async () => {
  const { default: ts } = await import('typescript');
  const source = await readFile(appTestSource('prod-src-lib-access-extension-worker.ts'), 'utf8');
  const js = ts.transpileModule(source.replace(/^import .*;$/gm, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText.replace(/^export /gm, '');
  const expiry = new Date(Date.now()+86400000), op = { id: randomUUID(), registration_id: 7, status: 'pending', registration_status: 'verified', access_revoked_at: null, current_deadline: expiry, previous_expires_at: expiry, new_expires_at: new Date(expiry.getTime()+86400000), duration_hours: 24, requested_by: 'test' };
  const target = { hotspot_login_id:11, device_id:2, mikrotik_username:'guest-7-2-abcdef12', mikrotik_user_id:'*1', previous_ends_at:expiry, new_ends_at:op.new_expires_at, desired_limit_seconds:null };
  let limit=86400, patches=0, persisted=0, expiryChecks=0;
  const client={async query(sql,v){if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};if(sql.includes('SELECT e.*,r.status'))return {rows:[{...op}]};if(sql.includes('SELECT id FROM public.guest_activation_operations'))return {rowCount:0,rows:[]};if(sql.includes('SELECT * FROM public.guest_access_extension_targets'))return {rowCount:1,rows:[{...target}]};if(sql.includes('SELECT id,device_id,mikrotik_username'))return {rowCount:1,rows:[{id:11,device_id:2,mikrotik_username:target.mikrotik_username,mikrotik_user_id:'*1',ends_at:expiry}]};if(sql.includes('SET desired_limit_seconds=$3'))target.desired_limit_seconds=v[2];if(sql.includes("SET status='succeeded'"))op.status='succeeded';if(sql.includes('SET status=CASE'))op.status=v[2]?'needs_review':'retry_pending';if(sql.startsWith('UPDATE public.hotspot_logins'))persisted++;return {rowCount:1,rows:[]};},release(){}};
  const pool={async connect(){return client;},async query(sql){return {rows:sql.includes('SELECT id,registration_id')&&['pending','retry_pending'].includes(op.status)?[{id:op.id,registration_id:7}]:[]};}};
  const {startAccessExtensionWorker,parseRouterDuration,parseRouterLimit}=new Function('pool','config','process',js+';return {startAccessExtensionWorker,parseRouterDuration,parseRouterLimit};')(pool,{}, {env:{APP_ENV:'test'}});
  const router={read:async()=>limit,set:async(_n,_i,seconds)=>{patches++;limit=seconds;throw new Error('response lost');},ensureExpiry:async(username,id,previous,next)=>{
    assert.equal(username,target.mikrotik_username);assert.equal(id,target.mikrotik_user_id);
    assert.equal(previous.getTime(),expiry.getTime());assert.equal(next.getTime(),op.new_expires_at.getTime());expiryChecks++;
  }}, logger={info(){},error(){}};
  const runWorker=()=>startAccessExtensionWorker(logger,{once:true,router});
  await runWorker();assert.equal(op.status,'retry_pending');assert.equal(persisted,0);assert.equal(target.desired_limit_seconds,172800);
  assert.equal(expiryChecks,0);
  await runWorker();assert.equal(op.status,'succeeded');assert.equal(patches,1);assert.equal(limit,172800);assert.equal(persisted,1);
  assert.equal(expiryChecks,1);
  assert.equal(parseRouterDuration('1d02:03:04'),93784);assert.equal(parseRouterDuration('1w2d3h4m5s'),788645);
  for(const value of ['', '0s', 'none', '00:99:00', null])assert.throws(()=>parseRouterDuration(value));
  for(const value of [undefined, '', '0s', '00:00:00', '0:00:00'])assert.equal(parseRouterLimit(value),0);
  assert.equal(parseRouterLimit('2d06:49:55'),parseRouterDuration('2d06:49:55'));
  op.status='pending';target.desired_limit_seconds=null;target.router_confirmed_at=null;limit=0;patches=0;persisted=0;
  await startAccessExtensionWorker(logger,{once:true,router});
  assert.equal(op.status,'succeeded');assert.equal(patches,0);assert.equal(persisted,1);assert.equal(target.desired_limit_seconds,null);assert.equal(expiryChecks,2);
  op.status='pending';target.desired_limit_seconds=172800;
  await startAccessExtensionWorker(logger,{once:true,router});
  assert.equal(op.status,'needs_review');assert.equal(patches,0);assert.equal(persisted,1);assert.equal(expiryChecks,2);
});


function reactivationFixture(overrides = {}) {
  const calls=[], previous=new Date(Date.now()-86400000), starts=new Date();
  const row={id:7,status:'cancelled',access_revoked_at:previous,access_revocation_operation_id:randomUUID(),cleanup_type:'revoke_access',cleanup_status:'succeeded',cleanup_actor:'system:expiry-cleanup',cleanup_completed_at:previous,within_retention:true,has_prior_access:true,has_active_access:false,expires_at:previous,checked_at:starts,...overrides};
  const client={async query(sql,v){
    calls.push({sql,v});
    if(sql.includes('FROM public.registrations r'))return {rowCount:1,rows:[row]};
    if(sql.includes('WHERE requested_by=$1 AND idempotency_key=$2'))return {rowCount:0,rows:[]};
    if(sql.includes('SELECT DISTINCT ON (h.device_id)'))return {rowCount:1,rows:[{id:11,device_id:2,mikrotik_username:'guest-7-2-abcdef12',mikrotik_user_id:'*1',profile:'day',client_mac:'AA:BB:CC:DD:EE:FF'}]};
    if(sql.includes('INSERT INTO public.guest_access_reactivations'))return {rowCount:1,rows:[{id:v[0],status:'pending',starts_at:v[7],new_expires_at:new Date(v[7].getTime()+v[5]*3600000)}]};
    return {rowCount:0,rows:[]};
  },release(){}};
  return {calls,row,starts,pool:{async connect(){return client;}},input:{registrationId:7,actor:'test-admin',durationHours:24,idempotencyKey:randomUUID(),expectedExpiresAt:previous.toISOString()}};
}
for(const durationHours of [24,120,240,360,480,600,720])test('Reactivation: '+durationHours+' hours start now, not at old expiry',async()=>{
  const f=reactivationFixture();
  const {requestAccessReactivation}=await loadIsolatedAdminModule('admin-prod-src-access-reactivation.js',{pool:f.pool,randomUUID,extensionHours:[24,120,240,360,480,600,720]},['requestAccessReactivation']);
  const result=await requestAccessReactivation({...f.input,durationHours});
  assert.equal(result.starts_at.getTime(),f.starts.getTime());assert.equal(result.new_expires_at.getTime(),f.starts.getTime()+durationHours*3600000);
  assert.equal(f.calls.some(c=>/UPDATE public\.(registrations|hotspot_logins)/.test(c.sql)),false);assert.equal(f.calls.at(-1).sql,'COMMIT');
});
for(const [name,overrides] of [['manual revocation',{cleanup_actor:'admin'}],['deletion request',{cleanup_type:'delete_guest'}],['outside retention',{within_retention:false}],['cleanup unfinished',{cleanup_status:'running'}],['active access',{has_active_access:true}],['unverified guest',{status:'pending'}]])test('Reactivation rejects '+name,async()=>{
  const f=reactivationFixture(overrides);
  const {requestAccessReactivation}=await loadIsolatedAdminModule('admin-prod-src-access-reactivation.js',{pool:f.pool,randomUUID,extensionHours:[24,120,240,360,480,600,720]},['requestAccessReactivation']);
  await assert.rejects(requestAccessReactivation(f.input));assert.equal(f.calls.some(c=>c.sql.includes('INSERT INTO')),false);assert.equal(f.calls.at(-1).sql,'ROLLBACK');
});
test('Reactivation UI has seven options, 24h default and explicit from-now confirmation',async()=>{
  const source=await readServerSource('js');
  const a=source.indexOf('function historyPanelHtml('),b=source.indexOf('function dashboardHtml(',a);
  const html=new Function(source.slice(a,b)+';return historyPanelHtml();')();
  const section=html.match(/<section[^>]*data-access-reactivation[\s\S]*?<\/section>/)[0];
  assert.deepEqual([...section.matchAll(/<option value="(\d+)"/g)].map(m=>Number(m[1])),[24,120,240,360,480,600,720]);assert.match(section,/value="24" selected/);
  const code=await dashboardBrowserCode();assert.match(code,/M\("from_now"\)/);assert.match(M("from_now"),/ab jetzt reaktivieren\?/);assert.match(code,/Date\.now\(\) \+ Number\(reactivationSelect\.value\)/);
  assert.ok(source.indexOf('registerAccessReactivationRoutes(app);')>source.indexOf('registerAdminAuthGuard(app);'));
});
async function isolateAppSource(file,dependencies,names){
  const {default:ts}=await import('typescript');
  const source=await readFile(appTestSource(file),'utf8');
  const js=ts.transpileModule(source.replace(/^import .*;$/gm,''),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText.replace(/^export /gm,'');
  return new Function(...Object.keys(dependencies),js+';return {'+names.join(',')+'};')(...Object.values(dependencies));
}
for(const [label,retentionDue,expected] of [['before 10 days',false,'revoke_access'],['at or after 10 days',true,'delete_guest']])test('Retention: '+label,async()=>{
  const calls=[];
  const client={async query(sql,v){calls.push({sql,v});if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:true}]};if(sql.includes('SELECT access_revocation_operation_id'))return {rowCount:1,rows:[{access_revocation_operation_id:null}]};if(sql.includes('FROM deadlines WHERE id=$1'))return {rowCount:1,rows:[{id:7,deadline:new Date(0),retention_due:retentionDue}]};return {rowCount:0,rows:[]};},release(){}};
  const {queueExpiredRegistration}=await isolateAppSource('prod-src-lib-expiry-cleanup.ts',{pool:{async connect(){return client;}},randomUUID},['queueExpiredRegistration']);
  assert.equal(await queueExpiredRegistration(7),true);assert.equal(calls.find(c=>c.sql.includes('INSERT INTO public.guest_access_operations')).v[3],expected);
});
for(const uncertain of [false,true])test('Reactivation worker: '+(uncertain?'uncertain creation never retries a second account':'verified accounts precede registration release'),async()=>{
  const id=randomUUID(),revocation=randomUUID(),oldExpiry=new Date(Date.now()-86400000);
  const op={id,registration_id:7,status:'pending',registration_status:'cancelled',access_revoked_at:oldExpiry,current_revocation_id:revocation,revocation_operation_id:revocation,cleanup_type:'revoke_access',cleanup_status:'succeeded',cleanup_actor:'system:expiry-cleanup',cleanup_completed_at:oldExpiry,within_retention:true,has_active_access:false,current_deadline:oldExpiry,previous_expires_at:oldExpiry,starts_at:new Date(),new_expires_at:new Date(Date.now()+86400000),duration_hours:24,requested_by:'test-admin'};
  const target={device_id:2,hotspot_login_id:11,device_status:'cancelled',login_registration_id:7,login_device_id:2,login_active:false,old_username:'guest-7-2-abcdef12',previous_mikrotik_username:'guest-7-2-abcdef12',old_user_id:'*1',previous_mikrotik_user_id:'*1',old_profile:'day',profile:'day',client_mac:'AA:BB:CC:DD:EE:FF',mikrotik_username:'guest-7-2-'+id.slice(0,8),mikrotik_user_id:null,router_create_state:'not_started',password_ciphertext:null,password_iv:null,password_tag:null};
  let creates=0,releases=0;const events=[],accounts=new Map();
  const client={async query(sql,v){
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};
    if(sql.includes('SELECT a.*,r.status'))return {rows:[{...op}]};
    if(sql.includes('SELECT id FROM public.guest_activation_operations'))return {rowCount:0,rows:[]};
    if(sql.includes('SELECT t.*,d.client_mac'))return {rowCount:1,rows:[{...target}]};
    if(sql.includes('SET password_ciphertext=$3')){Object.assign(target,{password_ciphertext:v[2],password_iv:v[3],password_tag:v[4]});return {rowCount:1,rows:[{password_ciphertext:v[2],password_iv:v[3],password_tag:v[4]}]};}
    if(sql.includes("SET router_create_state='outcome_unknown'"))target.router_create_state='outcome_unknown';
    if(sql.includes('SET mikrotik_user_id=$3')){target.mikrotik_user_id=v[2];target.router_create_state='confirmed';}
    if(sql.includes("SET status='verified',expires_at")){releases++;events.push('release');}
    if(sql.includes("SET status='succeeded',completed_at"))op.status='succeeded';
    if(sql.includes('SET status=CASE'))op.status=v[2]?'cancelled':v[3]?'needs_review':'retry_pending';
    return {rowCount:1,rows:[{id:11,device_id:2}]};
  },release(){}};
  const pool={async connect(){return client;},async query(sql){return {rows:sql.includes('SELECT id,registration_id')&&['pending','retry_pending'].includes(op.status)?[{id,registration_id:7}]:[]};}};
  const {randomBytes}=await import('node:crypto');
  const {startAccessReactivationWorker}=await isolateAppSource('prod-src-lib-access-reactivation-worker.ts',{pool,config:{access:{maxDevicesPerAccess:3}},process:{env:{APP_ENV:'test'}},randomBytes,encryptCredential:()=>({ciphertext:'encrypted-fixture',iv:'fixture-iv',tag:'fixture-tag'}),decryptCredential:()=> 'fixture-only'},['startAccessReactivationWorker']);
  const router={lookup:async username=>accounts.has(username)?[accounts.get(username)]:[],create:async input=>{creates++;events.push('create');const account={id:'*A',username:input.username,profile:input.profile};accounts.set(input.username,account);if(uncertain)throw new Error('response lost');return account;}};
  await startAccessReactivationWorker({info(){},error(){}},{once:true,router});
  assert.equal(creates,1);assert.equal(op.status,uncertain?'needs_review':'succeeded');assert.equal(releases,uncertain?0:1);
  if(!uncertain)assert.deepEqual(events,['create','release']);
  await startAccessReactivationWorker({info(){},error(){}},{once:true,router});assert.equal(creates,1);
});
