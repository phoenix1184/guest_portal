import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { createRouterImportStore } from '../dist/admin-prod-src-router-import-store.js';
import { registerRouterImportRoutes } from '../dist/admin-prod-src-router-import-routes.js';
import { routerReconciliationMarkup, routerReconciliationBrowserScript } from '../dist/admin-prod-src-router-reconciliation-ui.js';
import { adminI18n } from './i18n-test-globals.mjs';

const storeSource = readFileSync(new URL('./router-import-store.test.mjs', import.meta.url), 'utf8');
const storeStart = storeSource.indexOf('const actor ='), storeEnd = storeSource.indexOf('async function diagnosisFixture');
assert.ok(storeStart >= 0 && storeEnd > storeStart);
const { fixture, actor } = new Function('assert', 'createRouterImportStore', storeSource.slice(storeStart, storeEnd) + '; return { fixture, actor };')(assert, createRouterImportStore);
const browserUrl = new URL('./router-import-ui.test.mjs', import.meta.url);
const browserSource = readFileSync(browserUrl, 'utf8');
const browserStart = browserSource.indexOf('const helpers ='), browserEnd = browserSource.indexOf('\nfor (const choice');
assert.ok(browserStart >= 0 && browserEnd > browserStart);
const { importFixture, flush } = new Function('assert', 'readFileSync', 'routerReconciliationMarkup', 'routerReconciliationBrowserScript', 'fixtureUrl', browserSource.slice(browserStart, browserEnd).replaceAll('import.meta.url', 'fixtureUrl') + '; return { importFixture, flush };')(assert, readFileSync, routerReconciliationMarkup, routerReconciliationBrowserScript, browserUrl.href);

const corruptions = [
  ['metadata_format', row => { row.metadata_json = null; }],
  ['schema_version', row => { row.metadata_json.schemaVersion = 9; }],
  ['request_id', row => { row.metadata_json.requestId = 'PRIVATE_REQUEST'; }],
  ['state', row => { row.metadata_json.state = 'PRIVATE_STATE'; }],
  ['action_state', row => { row.metadata_json.state = 'executing'; }],
  ['plan_format', row => { row.metadata_json.plan = null; }],
  ['plan_version', row => { row.metadata_json.plan.version = 9; }],
  ['actor_mismatch', row => { row.metadata_json.plan.actor = 'PRIVATE_ACTOR'; }],
  ['registration_mismatch', row => { row.metadata_json.plan.registrationId = 702; }],
  ['time_window', row => { row.metadata_json.plan.createdAt = 'PRIVATE_TIME'; }],
  ['time_window', row => { row.metadata_json.plan.expiresAt = row.metadata_json.plan.createdAt; }],
  ['targets_format', row => { row.metadata_json.plan.targets = []; }],
  ['target_identity', row => { row.metadata_json.plan.targets[0].username = 'PRIVATE_USERNAME'; }],
  ['target_identity', row => { row.metadata_json.plan.targets[0].routerId = '*0'; }],
  ['target_duplicate', row => { row.metadata_json.plan.targets.push({ ...row.metadata_json.plan.targets[0] }); }],
  ['confirmation_text', row => { row.metadata_json.plan.confirmationText = 'PRIVATE_CONFIRMATION'; }],
  ['digest_format', row => { row.metadata_json.plan.digest = 'PRIVATE_DIGEST'; }],
  ['digest_mismatch', row => { row.metadata_json.plan.digest = '0'.repeat(64); }]
];
for (const [index, [code, corrupt]] of corruptions.entries()) test('Invalid import diagnosis: precise read-only reason ' + index + ' / ' + code, async t => {
  const f = fixture(t), job = await f.preview(); corrupt(f.state.rows[0]);
  const before = JSON.stringify(f.state.rows), offset = f.state.calls.length;
  const diagnosis = await f.store.diagnose(actor, job.id);
  assert.equal(diagnosis.status, 'invalid'); assert.equal(diagnosis.assessment, 'invalid_stored_job');
  assert.equal(diagnosis.canRetry, false); assert.equal(diagnosis.canConfirm, false); assert.equal(diagnosis.inventoryChecked, false);
  assert.ok(diagnosis.validationIssues.some(issue => issue.code === code)); assert.ok(diagnosis.validationIssues.length <= 16);
  for (const key of ['registrationPresent','deviceReferencePresent','loginReferencePresent','completionRecordPresent','matchingCompletionRecordPresent']) assert.equal(diagnosis[key], null);
  assert.doesNotMatch(JSON.stringify(diagnosis), /PRIVATE_|guest-701|abcdef12/);
  assert.equal(JSON.stringify(f.state.rows), before);
  assert.ok(f.state.calls.slice(offset).every(call => !/^(INSERT|UPDATE|DELETE|TRUNCATE)/i.test(call.text) && !/FOR UPDATE|pg_try_advisory|AS registration_present/.test(call.text)));
  await assert.rejects(f.approve(job), /ROUTER_IMPORT_STORED_JOB_INVALID/);
  assert.equal(JSON.stringify(f.state.rows), before);
});

test('Invalid import diagnosis: marker presence is not proof of absence or permission to retry', async t => {
  const f = fixture(t), job = await f.preview();
  Object.assign(f.state.rows[0].metadata_json, { startedAt: null, claimFingerprint: 'PRIVATE_CLAIM' });
  f.state.rows[0].metadata_json.plan.digest = '0'.repeat(64);
  const value = await f.store.diagnose(actor, job.id);
  assert.equal(value.executionMarkerPresent, true); assert.equal(value.canRetry, false); assert.equal(value.completionRecordPresent, null);
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_CLAIM/);
  assert.equal(await f.store.diagnose('other-admin', job.id), null);
});

async function http(store, run) {
  const env = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user', ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24', ADMIN_PUBLIC_ORIGIN: 'https://admin.test.invalid' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  const logs = [], stream = new Writable({ write(chunk, encoding, done) { for (const line of String(chunk).trim().split('\n')) if (line) logs.push(JSON.parse(line)); done(); } });
  const app = Fastify({ logger: { level: 'debug', stream }, trustProxy: false });
  try {
    registerRouterImportRoutes(app, { pool: { async connect() { throw new Error('PRIVATE_UNEXPECTED_CONNECTION'); } }, store, executionEnabled: false, authorize: request => request.headers['x-test-elevation'] === 'yes' });
    await app.ready();
    const get = (id, headers = {}) => app.inject({ method: 'GET', url: '/api/maintenance/router-import/diagnosis?id=' + id, remoteAddress: '192.0.2.10', headers: { 'x-forwarded-user': actor, 'x-test-elevation': 'yes', ...headers } });
    await run({ get, logs });
  } finally { await app.close(); for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test('Invalid import diagnosis HTTP: real store returns reason, correlates safe warning and retains authorization', async t => {
  const f = fixture(t), job = await f.preview(); f.state.rows[0].metadata_json.plan.actor = 'PRIVATE_ACTOR';
  const before = JSON.stringify(f.state.rows);
  await http(f.store, async ({ get, logs }) => {
    const denied = await get(job.id, { 'x-test-elevation': 'no' }); assert.equal(denied.statusCode, 403);
    const reply = await get(job.id); assert.equal(reply.statusCode, 200, reply.body);
    const body = reply.json(), log = logs.find(entry => entry.event === 'router_import_validation_failed');
    assert.ok(log); assert.equal(log.approvalId, job.id); assert.equal(log.registrationId, 701);
    assert.equal(log.requestId, body.requestId); assert.equal(log.canRetry, false); assert.equal(log.inventoryChecked, false);
    assert.ok(log.validationIssues.some(issue => issue.code === 'actor_mismatch'));
    assert.doesNotMatch(reply.body + JSON.stringify(log), /PRIVATE_ACTOR|guest-701|abcdef12/);
    assert.match(String(reply.headers['cache-control']), /no-store/);
    assert.equal((await get(job.id, { 'x-forwarded-user': 'other-admin' })).statusCode, 404);
  });
  assert.equal(JSON.stringify(f.state.rows), before);
});

test('Invalid import diagnosis HTTP: permission SQLSTATE survives a safe cause chain without raw error leakage', async t => {
  const f = fixture(t), cause = Object.assign(new Error('PRIVATE_SQL_AND_CREDENTIALS'), { code: '42501' });
  const error = new Error('PRIVATE_WRAPPER', { cause }); cause.cause = error;
  await http({ ...f.store, async diagnose() { throw error; } }, async ({ get, logs }) => {
    const reply = await get('12'); assert.equal(reply.statusCode, 503);
    const log = logs.find(entry => entry.event === 'router_import_diagnosis_result');
    assert.ok(log); assert.equal(log.sqlState, '42501'); assert.equal(log.approvalId, '12'); assert.equal(log.level, 50);
    assert.doesNotMatch(reply.body + JSON.stringify(log), /PRIVATE_/);
  });
});

test('Invalid import diagnosis HTTP: error getters are never invoked', async t => {
  const f = fixture(t); let invoked = false;
  const error = Object.defineProperty({}, 'cause', { get() { invoked = true; throw new Error('PRIVATE_GETTER'); } });
  await http({ ...f.store, async diagnose() { throw error; } }, async ({ get, logs }) => {
    assert.equal((await get('12')).statusCode, 503); assert.equal(invoked, false);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_GETTER/);
  });
});

function retiredSelectionFixture(options = {}) {
  const row = { id: '12', actor_id: actor, target_id: '1', action: 'router_import_confirmed', metadata_json: options.empty === false ? { requestId: '11111111-1111-4111-8111-111111111111' } : {} };
  const calls = []; let acquired = 0, released = 0;
  const client = { release() { released++; }, async query(config) {
    const text = config.text.trim(), values = config.values ?? []; calls.push({ text, values });
    if (['BEGIN','COMMIT','ROLLBACK'].includes(text) || text.startsWith('SET ')) return { rows: [] };
    assert.ok(text.startsWith('SELECT a.id::text'), 'status selection only');
    assert.ok(text.includes("a.actor_id=$1") && text.includes("a.target_type='registration'") && text.includes("a.result='success'"));
    const filtered = text.includes('current_registration');
    if (filtered) for (const guard of ["a.metadata_json='{}'::jsonb", "deleted.result='success'", "deleted.target_id=a.target_id", "deleted.id>a.id", "deleted.occurred_at>=a.occurred_at", "AND NOT EXISTS(SELECT 1 FROM public.registrations", "AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log pending", "pending.target_id=a.target_id", "pending.result='success'", "'router_import_confirmed','router_maintenance_confirmed'", "'execution_pending','executing','needs_review'"]) assert.ok(text.includes(guard), guard);
    const owned = values[0] === actor;
    const selected = text.includes('a.id=$2::bigint') ? values[1] === row.id : text.includes("a.metadata_json->>'requestId'=$2") ? values[1] === row.metadata_json.requestId : true;
    const retired = options.empty !== false && options.deleted === true && options.registration !== true && options.pending !== true;
    return { rows: owned && selected && !(filtered && retired) ? [structuredClone(row)] : [] };
  } };
  const store = createRouterImportStore({ pool: { async connect() { acquired++; return client; } }, executionEnabled: false });
  return { store, calls, verify() { assert.equal(acquired, released); assert.ok(calls.every(call => !/^(INSERT|UPDATE|DELETE|TRUNCATE)/i.test(call.text) && !/FOR UPDATE/.test(call.text))); } };
}

for (const empty of [false,true]) for (const deleted of [false,true]) for (const registration of [false,true]) for (const pending of [false,true]) test('Import status selection: retirement requires every guard / ' + [empty,deleted,registration,pending].join('/'), async () => {
  const f = retiredSelectionFixture({ empty, deleted, registration, pending });
  const value = await f.store.get(actor);
  if (empty && deleted && !registration && !pending) assert.equal(value, null);
  else { assert.equal(value.status, 'invalid'); assert.equal(value.id, '12'); assert.equal(value.canRetry, false); assert.equal(value.canConfirm, false); }
  f.verify();
});

test('Import status selection: explicit ID remains visible and actor isolation remains enforced', async () => {
  const f = retiredSelectionFixture({ deleted: true });
  assert.equal((await f.store.get(actor, { id: '12' })).status, 'invalid');
  assert.equal(await f.store.get('other-admin', { id: '12' }), null);
  assert.ok(f.calls.filter(call => call.text.startsWith('SELECT')).every(call => !call.text.includes('current_registration'))); f.verify();
});

test('Import status selection: explicit request key never uses the historical-default filter', async () => {
  const f = retiredSelectionFixture({ empty: false, deleted: true });
  const value = await f.store.get(actor, { requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(value.status, 'invalid'); assert.equal(value.canConfirm, false);
  assert.ok(f.calls.filter(call => call.text.startsWith('SELECT')).every(call => !call.text.includes('current_registration'))); f.verify();
});

function emptyEvidenceFixture(options = {}) {
  const row = { id: '12', actor_id: actor, target_id: options.target ?? '1', action: 'router_import_confirmed', metadata_json: {} };
  const calls = [], facts = { metadata_type: 'object', metadata_empty: true, linked_import_completion: false, deletion_after: false, registration_exists: false, ...options.facts };
  let acquired = 0, released = 0;
  const client = { release() { released++; }, async query(config) {
    const text = config.text.trim(), values = config.values ?? []; calls.push({ text, values });
    if (['BEGIN','COMMIT','ROLLBACK'].includes(text) || text.startsWith('SET ')) return { rows: [] };
    if (text.startsWith('SELECT a.id::text')) return { rows: values[0] === actor && values[1] === row.id ? [structuredClone(row)] : [] };
    if (text.startsWith('SELECT jsonb_typeof')) {
      assert.deepEqual(values, ['12', actor, options.target ? null : 1]);
      for (const guard of ["a.actor_id=$2", "a.id=$1::bigint", "c.metadata_json->>'approvalId'=a.id::text", "c.actor_id=$2", "d.id>a.id", "d.occurred_at>=a.occurred_at", "d.result='success'", "CASE WHEN $3::int IS NULL"]) assert.ok(text.includes(guard), guard);
      if (options.error) throw options.error;
      return { rows: options.missing ? [] : [structuredClone(facts)] };
    }
    throw new Error('UNEXPECTED_EVIDENCE_SQL');
  } };
  const store = createRouterImportStore({ pool: { async connect() { acquired++; return client; } }, executionEnabled: false });
  return { store, row, calls, verify() { assert.equal(acquired, released); assert.ok(calls.every(call => !/^(INSERT|UPDATE|DELETE|TRUNCATE|LOCK)/i.test(call.text) && !/FOR UPDATE|pg_try_advisory/.test(call.text))); } };
}

for (const deletion of [false,true]) for (const completed of [false,true]) for (const exists of [false,true]) test('Empty import evidence: SQL facts remain observations / ' + [deletion,completed,exists].join('/'), async () => {
  const f = emptyEvidenceFixture({ facts: { deletion_after: deletion, linked_import_completion: completed, registration_exists: exists } }), before = JSON.stringify(f.row);
  const value = await f.store.diagnose(actor, '12');
  assert.deepEqual(value.storedJobEvidence, { metadataType: 'object', metadataEmpty: true, linkedImportCompletion: completed, deletionAfter: deletion, registrationExists: exists });
  assert.equal(value.status, 'invalid'); assert.equal(value.assessment, 'invalid_stored_job'); assert.equal(value.canRetry, false); assert.equal(value.canConfirm, false);
  assert.equal(value.inventoryChecked, false); assert.equal(value.completionRecordPresent, null); assert.equal(value.matchingCompletionRecordPresent, null);
  assert.equal(JSON.stringify(f.row), before); assert.ok(f.calls.some(call => call.text.includes('REPEATABLE READ, READ ONLY'))); f.verify();
});

for (const facts of [{ metadata_type: 'string' }, { metadata_empty: false }, { linked_import_completion: null }, { deletion_after: null }, { registration_exists: null }, { deletion_after: 'PRIVATE_VALUE' }]) test('Empty import evidence: incomplete SQL facts fail closed / ' + JSON.stringify(facts), async () => {
  const f = emptyEvidenceFixture({ facts }); await assert.rejects(f.store.diagnose(actor, '12'), /ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE/);
  assert.ok(f.calls.some(call => call.text === 'ROLLBACK')); f.verify();
});

test('Empty import evidence: invalid audit registration never becomes a guessed inventory target', async () => {
  const f = emptyEvidenceFixture({ target: 'PRIVATE_INVALID_TARGET', facts: { deletion_after: null, registration_exists: null } });
  const value = await f.store.diagnose(actor, '12'); assert.equal(value.registrationId, null); assert.equal(value.storedJobEvidence.deletionAfter, null); assert.equal(value.storedJobEvidence.registrationExists, null);
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_/); f.verify();
});

test('Empty import evidence: foreign actors cannot reach the evidence probe', async () => {
  const f = emptyEvidenceFixture(); assert.equal(await f.store.diagnose('other-admin', '12'), null);
  assert.ok(f.calls.every(call => !call.text.startsWith('SELECT jsonb_typeof'))); f.verify();
});

test('Empty import evidence HTTP: SQL facts are logged and correlated without granting recovery', async () => {
  const f = emptyEvidenceFixture({ facts: { deletion_after: true } });
  await http(f.store, async ({ get, logs }) => {
    const reply = await get('12'); assert.equal(reply.statusCode, 200, reply.body);
    const body = reply.json(), log = logs.find(entry => entry.event === 'router_import_validation_failed');
    assert.ok(log); assert.deepEqual(log.storedJobEvidence, body.diagnosis.storedJobEvidence); assert.equal(log.requestId, body.requestId);
    assert.equal(log.storedJobEvidence.deletionAfter, true); assert.equal(body.diagnosis.canRetry, false); assert.equal(body.diagnosis.canConfirm, false);
  }); f.verify();
});

test('Empty import evidence HTTP: a denied probe is an error, never an empty successful result', async () => {
  const f = emptyEvidenceFixture({ error: Object.assign(new Error('PRIVATE_PROBE_ERROR'), { code: '42501' }) });
  await http(f.store, async ({ get, logs }) => {
    const reply = await get('12'); assert.equal(reply.statusCode, 503); assert.equal(reply.json().diagnosis, undefined);
    assert.equal(logs.find(entry => entry.event === 'router_import_diagnosis_result')?.sqlState, '42501'); assert.doesNotMatch(reply.body + JSON.stringify(logs), /PRIVATE_PROBE_ERROR/);
  }); f.verify();
});

for (const deletion of [false,true]) test('Empty import evidence UI: facts are displayed without converting missing receipts to nonexecution / ' + deletion, async () => {
  const f = await invalidBrowser(); f.state.invalidDiagnosisChanges = { storedJobEvidence: { metadataType: 'object', metadataEmpty: true, linkedImportCompletion: false, deletionAfter: deletion, registrationExists: false } };
  await f.click('import-diagnosis'); const output = f.nodes['import-diagnosis-result'].textContent;
  for (const text of ['SQL bestätigt leere Metadaten','Späterer Löschbeleg','kein erhaltener Beleg gefunden','Registrierung aktuell: nicht vorhanden','Fehlende Belege beweisen keine Nichtausführung']) assert.ok(output.includes(text), output);
  assert.equal(f.nodes['import-close-rejected'].hidden, true); assert.ok(f.state.requests.filter(request => request.url.startsWith('/api/maintenance/router-import')).every(request => request.init.method !== 'POST'));
});

for (const change of [{ metadataType: 'PRIVATE_TYPE' }, { metadataEmpty: false }, { linkedImportCompletion: null }, { deletionAfter: null }, { registrationExists: 'PRIVATE_VALUE' }]) test('Empty import evidence UI: malformed facts are hidden / ' + JSON.stringify(change), async () => {
  const f = await invalidBrowser(); f.state.invalidDiagnosisChanges = { storedJobEvidence: { metadataType: 'object', metadataEmpty: true, linkedImportCompletion: false, deletionAfter: false, registrationExists: false, ...change } };
  await f.click('import-diagnosis'); const output = f.nodes['import-diagnosis-result'].textContent;
  assert.match(output, /Diagnose nicht bestätigt/); assert.doesNotMatch(output, /PRIVATE_/); assert.equal(f.nodes['import-close-rejected'].hidden, true);
});

async function invalidBrowser() {
  const f = importFixture(); await f.ready;
  f.state.importJob = { id: '61', registrationId: 3, status: 'invalid', canConfirm: false, canRetry: false, errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID' };
  await f.click('import-status');
  const handler = f.state.handler;
  f.state.handler = async (url, init) => {
    if (url !== '/api/maintenance/router-import/diagnosis?id=61') return handler(url, init);
    if (f.state.diagnosisGate) await f.state.diagnosisGate;
    return { ok: true, status: 200, async json() { return { requestId: 'req-diagnosis-test', diagnosis: { id: '61', registrationId: 3, status: 'invalid', assessment: 'invalid_stored_job', errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID', canRetry: false, canConfirm: false, inventoryChecked: false, executionMarkerPresent: false, registrationPresent: null, deviceReferencePresent: null, loginReferencePresent: null, completionRecordPresent: null, matchingCompletionRecordPresent: null, validationIssues: [{ code: 'digest_mismatch', field: 'plan.digest', expected: 'canonical digest', actualType: 'string' }], ...f.state.invalidDiagnosisChanges } }; } };
  };
  return f;
}

test('Invalid import diagnosis UI: existing button works, shows safe details and never enables any write', async () => {
  const f = await invalidBrowser(); assert.equal(f.nodes['import-diagnosis'].disabled, false);
  await f.click('import-diagnosis');
  const output = f.nodes['import-diagnosis-result']; assert.equal(output.hidden, false);
  for (const text of ['Prüfsumme','plan.digest','nicht geprüft','req-diagnosis-test']) assert.ok(output.textContent.includes(text), output.textContent);
  assert.equal(f.nodes['import-close-rejected'].hidden, true); await f.click('import-close-rejected');
  assert.ok(f.state.requests.filter(request => request.url.startsWith('/api/maintenance/router-import')).every(request => request.init.method !== 'POST'));
});

for (const changes of [{ id: '62' }, { canRetry: true }, { canConfirm: true }, { registrationPresent: false }, { validationIssues: [{ code: 'PRIVATE_CODE', field: 'plan.digest', actualType: 'string' }] }, { validationIssues: [{ code: 'digest_mismatch', field: 'PRIVATE_FIELD', actualType: 'string' }] }]) test('Invalid import diagnosis UI: malformed response never grants recovery / ' + JSON.stringify(changes), async () => {
  const f = await invalidBrowser(); f.state.invalidDiagnosisChanges = changes; await f.click('import-diagnosis');
  assert.match(f.nodes['import-diagnosis-result'].textContent, /Diagnose nicht bestätigt/);
  assert.doesNotMatch(f.nodes['import-diagnosis-result'].textContent, /PRIVATE_/); assert.equal(f.nodes['import-close-rejected'].hidden, true);
});

for (const leave of ['tab','lock']) test('Invalid import diagnosis UI: late response is hidden after leaving / ' + leave, async () => {
  const f = await invalidBrowser(); let release; f.state.diagnosisGate = new Promise(resolve => { release = resolve; });
  await f.click('import-diagnosis'); if (leave === 'tab') f.state.tabChange('day'); else await f.click('auth-lock');
  release(); await flush(); assert.equal(f.nodes['import-diagnosis-result'].hidden, true); assert.equal(f.nodes['import-close-rejected'].hidden, true);
});
