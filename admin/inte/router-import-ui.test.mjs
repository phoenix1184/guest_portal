import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { routerReconciliationMarkup, routerReconciliationBrowserScript } from '../dist/admin-prod-src-router-reconciliation-ui.js';
import { adminI18n } from './i18n-test-globals.mjs';

// Reuse only the existing fixture declarations, without executing its test cases.
const helpers = readFileSync(new URL('./router-reconciliation-ui.test.mjs', import.meta.url), 'utf8');
const first = helpers.indexOf('const markup ='), last = helpers.indexOf("\ntest('Router cards: preview targets only");
assert.ok(first >= 0 && last > first);
const { fixture, Element, response, flush, endpoint } = new Function('assert', 'routerReconciliationMarkup', 'routerReconciliationBrowserScript', helpers.slice(first, last) + ';return { fixture, Element, response, flush, endpoint };')(assert, routerReconciliationMarkup, routerReconciliationBrowserScript);
const base = '/api/maintenance/router-import';
const names = ['guest-3-25-deadbeef','guest-3-27-deadbeef'];
function importFixture(options = {}) {
  return fixture({ ...options, setup({ nodes, panel, state, document, window }) {
    const lookup = panel.querySelector, listeners = {};
    for (const prefix of ['maintenance','import']) {
      const area = new Element();
      for (const key of ['message','status','dialog','title','text','scope','devices','effects','yes','no','diagnosis','diagnosis-result','close-rejected']) nodes[prefix + '-' + key] = new Element();
      area.querySelector = selector => nodes[prefix + '-' + selector.slice('[data-maintenance-'.length, -1)] ?? null;
      if (prefix === 'maintenance') state.maintenanceArea = area; else state.importArea = area;
    }
    panel.querySelector = selector => selector === '[data-router-maintenance]' ? state.maintenanceArea : selector === '[data-router-import]' ? state.importArea : lookup(selector);
    panel.closest = selector => selector === '[data-router-panel]' ? { classList: { contains: name => name === 'active' && state.active } } : null;
    document.addEventListener = (name, callback) => { (listeners[name] ??= []).push(callback); };
    state.tabChange = tab => { state.active = tab === 'router'; for (const callback of listeners['guest-admin-tabchange'] ?? []) callback({ detail: { tab } }); };
    state.hide = () => { document.hidden = true; for (const callback of listeners.visibilitychange ?? []) callback({}); };
    state.timeouts = []; window.setTimeout = (callback, delay) => { state.timeouts.push({ callback, delay }); return state.timeouts.length; };
    state.data.status.checkedAt = state.time;
    state.data.status.report.orphans = names.map((username, index) => ({ username, users: [{ id: index ? '*4' : '*3', username }], sessions: [], cookies: [], issues: ['database_reference_missing'] }));
    state.importCapabilities = { executionEnabled: true, actions: ['import_router'] }; state.importJob = null;
    state.handler = async (url, init) => {
      if (url.startsWith('/api/maintenance/router-maintenance')) return response({ executionEnabled: true, actions: ['adopt_router','restore_router','delete_database'], job: null });
      if (!url.startsWith(base)) {
        if (url === endpoint + '/refresh') { state.time += 10; state.data.status.checkedAt = state.time; state.changeComparison?.(state.data.status); }
        return response(state.data);
      }
      if (url === base + '/diagnosis?id=61') {
        if (state.holdDiagnosis) await state.holdDiagnosis;
        return response({ diagnosis: { id: '61', registrationId: 3, status: 'needs_review', canRetry: false, errorCode: 'ROUTER_IMPORT_WORKER_PLAN_INVALID', assessment: 'rejected_before_execution_no_inventory_observed',
          executionMarkerPresent: false, registrationPresent: false, deviceReferencePresent: false, loginReferencePresent: false, completionRecordPresent: false, matchingCompletionRecordPresent: false,
          ...state.diagnosisChanges } });
      }
      if (url.endsWith('/close-rejected')) {
        assert.equal(init.method, 'POST'); assert.equal(init.headers['X-Guest-Admin-Action'], 'close-rejected-router-import'); assert.deepEqual(JSON.parse(init.body), { id: '61', digest: 'ab'.repeat(32), confirmed: true });
        if (state.rejectClosure) return { ok: false, status: 409, async json() { return { error: 'Bestand geändert; Auftrag bleibt gesperrt.' }; } };
        state.importJob = { ...state.importJob, status: 'cancelled', canConfirm: false };
        if (state.loseClosureResponse) throw new Error('PRIVATE_CLOSURE_RESPONSE_LOST');
      }
      if (url.endsWith('/preview')) {
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['registrationId','requestId']); assert.equal(body.registrationId, 3);
        state.importJob = { id: '61', requestId: body.requestId, registrationId: 3, action: 'import_router', status: 'awaiting_confirmation', confirmed: false, canConfirm: true,
          createdAt: state.time, expiresAt: state.time + 60000, digest: 'ab'.repeat(32), confirmationText: 'Registrierung #3 aus zwei Routerkonten importieren. Unbekannte Angaben bleiben unbekannt.',
          deviceIds: [25,27], targets: names.map((username, index) => ({ username, routerId: index ? '*4' : '*3' })) };
        state.changePlan?.(state.importJob); if (state.holdPreview) await state.holdPreview;
      }
      if (url.endsWith('/confirm')) {
        state.importJob = { ...state.importJob, confirmed: true, canConfirm: false, status: 'execution_pending' };
        if (state.loseConfirmationResponse) throw new Error('PRIVATE_IMPORT_RESPONSE_LOST');
      }
      return response({ ...state.importCapabilities, job: state.importJob });
    };
  } });
}
const requests = (f, suffix) => f.state.requests.filter(request => request.url === base + suffix);
const buttons = f => f.nodes.issues.querySelectorAll('[data-maintenance-action]');
async function choose(f) {
  await f.ready;
  const selection = f.nodes.issues.querySelectorAll('[data-router-selection]').find(value => value.value === 'router:' + names[0]);
  assert.ok(selection); selection.checked = true; selection.emit('change');
  const button = buttons(f).find(value => value.dataset.maintenanceAction === 'import_router' && !value.parentElement.hidden);
  assert.ok(button); assert.equal(button.disabled, false); button.emit('click'); await flush();
}

async function reviewFixture() {
  const f = importFixture(); await choose(f); await f.click('import-yes');
  f.state.importJob = { ...f.state.importJob, status: 'needs_review' };
  await f.click('import-status'); return f;
}

for (const choice of ['yes','no','lost-response','server-rejection']) test('Import recovery UI: diagnosis is read-only; closure requires explicit consent / ' + choice, async () => {
  const f = await reviewFixture();
  assert.equal(f.nodes['import-close-rejected'].hidden, true); await f.click('import-close-rejected'); assert.equal(requests(f, '/close-rejected').length, 0);
  await f.click('import-diagnosis');
  assert.equal(f.nodes['import-diagnosis-result'].hidden, false); assert.match(f.nodes['import-diagnosis-result'].textContent, /Vor Ausführung abgewiesen/);
  assert.equal(f.nodes['import-close-rejected'].hidden, false); assert.equal(f.nodes['import-close-rejected'].disabled, false);
  assert.equal(requests(f, '/close-rejected').length, 0); assert.equal(requests(f, '/diagnosis?id=61')[0].init.method, 'GET');
  f.state.confirm = choice !== 'no'; f.state.loseClosureResponse = choice === 'lost-response'; f.state.rejectClosure = choice === 'server-rejection';
  await f.click('import-close-rejected');
  assert.equal(f.state.confirmations.length, 1); assert.match(f.state.confirmations[0], /Auftrag #61/); assert.match(f.state.confirmations[0], /kein neuer Import/);
  assert.equal(requests(f, '/close-rejected').length, choice === 'no' ? 0 : 1);
  await f.click('import-close-rejected'); await f.tick(); await f.tick();
  if (choice === 'lost-response') await f.click('import-status');
  assert.equal(requests(f, '/close-rejected').length, choice === 'no' ? 0 : 1);
  assert.equal(requests(f, '/preview').length, 1); assert.equal(requests(f, '/confirm').length, 1);
  if (['yes','lost-response'].includes(choice)) assert.match(f.nodes['import-message'].textContent, /Auftrag geschlossen/);
  else assert.equal(f.state.importJob.status, 'needs_review');
  assert.doesNotMatch(f.nodes['import-message'].textContent, /PRIVATE_/);
});

for (const flag of ['executionMarkerPresent','registrationPresent','deviceReferencePresent','loginReferencePresent','completionRecordPresent','matchingCompletionRecordPresent']) test('Import recovery UI: any evidence of execution or existing data blocks closure / ' + flag, async () => {
  const f = await reviewFixture(); f.state.diagnosisChanges = { [flag]: true };
  await f.click('import-diagnosis'); assert.equal(f.nodes['import-close-rejected'].hidden, true);
  await f.click('import-close-rejected'); assert.equal(requests(f, '/close-rejected').length, 0);
});

for (const changes of [{ id: '62' }, { registrationId: 4 }, { canRetry: true }, { assessment: '__proto__' }, { errorCode: 'PRIVATE_ERROR' }]) test('Import recovery UI: mismatched or untrusted diagnosis never enables closure / ' + JSON.stringify(changes), async () => {
  const f = await reviewFixture(); f.state.diagnosisChanges = changes;
  await f.click('import-diagnosis'); await f.click('import-close-rejected');
  assert.equal(requests(f, '/close-rejected').length, 0); assert.doesNotMatch(f.nodes['import-diagnosis-result'].textContent, /PRIVATE_/);
});

for (const leave of ['tab','lock']) test('Import recovery UI: delayed diagnosis cannot survive leaving its authorized view / ' + leave, async () => {
  const f = await reviewFixture(); let release; f.state.holdDiagnosis = new Promise(resolve => { release = resolve; });
  await f.click('import-diagnosis'); if (leave === 'tab') f.state.tabChange('day'); else await f.click('auth-lock');
  release(); await flush(); assert.equal(f.nodes['import-diagnosis-result'].hidden, true);
  assert.equal(f.nodes['import-close-rejected'].hidden, true); assert.equal(requests(f, '/close-rejected').length, 0);
});

test('Import UI: grouped controls are idle, distinct from reference adoption and use existing timers', async () => {
  const f = importFixture(); await f.ready;
  assert.deepEqual(f.state.intervals.map(value => value.delay), [1000]);
  assert.equal(buttons(f).filter(value => value.dataset.maintenanceAction === 'import_router').length, 2);
  assert.equal(buttons(f).filter(value => value.dataset.maintenanceAction === 'adopt_router').length, 1);
  assert.ok(buttons(f).every(value => !value.disabled && value.parentElement.hidden));
  assert.ok(f.state.startupRequests.every(value => value.init.method !== 'POST'));
  assert.equal(f.nodes['import-dialog'].open, false);
  f.state.importCapabilities = { executionEnabled: false, actions: [] }; await f.click('status-load');
  assert.ok(buttons(f).filter(value => value.dataset.maintenanceAction === 'import_router').every(value => value.disabled));
  assert.ok(buttons(f).filter(value => value.dataset.maintenanceAction !== 'import_router').every(value => !value.disabled));
});

for (const choice of ['yes','no','escape','expired','leave','hidden','lost-response']) test('Import UI: full registration preview and explicit consent / ' + choice, async () => {
  const f = importFixture(); await choose(f);
  assert.equal(f.nodes['import-dialog'].open, true, f.nodes['import-message'].textContent);
  assert.match(f.nodes['import-scope'].textContent, /GESAMTE Registrierung #3 · 2 Gerät/);
  assert.match(f.nodes['import-scope'].textContent, /unbekannten Zugangszeiten/);
  assert.match(f.nodes['import-scope'].textContent, /24 Stunden ab Importzeitpunkt/);
  assert.match(f.nodes['import-scope'].textContent, /anschliessender Ablaufbereinigung/);
  assert.match(f.nodes['import-scope'].textContent, /gesperrte bleiben gesperrt/);
  assert.match(f.nodes['import-scope'].textContent, /Der Import verändert den Router nicht/);
  for (const device of [25,27]) assert.ok(f.nodes['import-devices'].textContent.includes('Gerät #' + device));
  for (const name of names) assert.ok(f.nodes['import-effects'].textContent.includes(name));
  assert.equal(requests(f, '/confirm').length, 0);
  const preview = requests(f, '/preview')[0]; assert.equal(preview.init.headers['X-Guest-Admin-Action'], 'preview-router-import');
  assert.deepEqual(JSON.parse(preview.init.body), { requestId: '11111111-1111-4111-8111-111111111111', registrationId: 3 });
  if (choice === 'escape') f.nodes['import-dialog'].emit('cancel');
  else if (choice === 'leave') f.state.tabChange('day');
  else if (choice === 'hidden') f.state.hide();
  else if (choice === 'expired') { f.state.time = f.state.importJob.expiresAt; await f.tick(); assert.equal(f.nodes['import-yes'].disabled, true); await f.click('import-yes'); await f.click('import-no'); }
  else { f.state.loseConfirmationResponse = choice === 'lost-response'; await f.click(choice === 'no' ? 'import-no' : 'import-yes'); }
  const accepted = ['yes','lost-response'].includes(choice);
  assert.equal(f.nodes['import-dialog'].open, false); assert.equal(requests(f, '/confirm').length, accepted ? 1 : 0);
  if (accepted) {
    const confirm = requests(f, '/confirm')[0]; assert.equal(confirm.init.headers['X-Guest-Admin-Action'], 'confirm-router-import');
    assert.deepEqual(JSON.parse(confirm.init.body), { id: '61', digest: 'ab'.repeat(32), confirmationText: f.state.importJob.confirmationText, confirmed: true });
    assert.doesNotMatch(f.nodes['import-message'].textContent, /Serverseitiger Abschluss bestätigt/);
  }
  await f.click('import-yes'); await f.tick(); await f.tick();
  assert.equal(requests(f, '/confirm').length, accepted ? 1 : 0); assert.equal(requests(f, '/preview').length, 1);
  assert.equal(f.state.requests.filter(value => value.init.method === 'POST' && ![base + '/preview',base + '/confirm',endpoint + '/refresh'].includes(value.url)).length, 0);
  assert.doesNotMatch(f.nodes['import-message'].textContent, /PRIVATE_/);
});

for (const kind of ['foreign-registration','protected-id','duplicate-router','duplicate-device','scope','action','request','digest','expired']) test('Import UI: unsafe preview never enables confirmation / ' + kind, async () => {
  const f = importFixture();
  f.state.changePlan = value => {
    if (kind === 'foreign-registration') value.targets[0].username = 'guest-4-25-deadbeef';
    if (kind === 'protected-id') value.targets[0].routerId = '*0';
    if (kind === 'duplicate-router') value.targets[1].routerId = value.targets[0].routerId;
    if (kind === 'duplicate-device') { value.targets[1].username = 'guest-3-25-abcdef12'; value.deviceIds = [25,25]; }
    if (kind === 'scope') value.deviceIds = [25,26];
    if (kind === 'action') value.action = 'adopt_router';
    if (kind === 'request') value.requestId = '22222222-2222-4222-8222-222222222222';
    if (kind === 'digest') value.digest = 'invalid';
    if (kind === 'expired') { value.createdAt -= 60001; value.expiresAt = f.state.time; }
  };
  await choose(f); assert.equal(f.nodes['import-dialog'].open, false); await f.click('import-yes'); assert.equal(requests(f, '/confirm').length, 0);
});

for (const kind of ['stale','unknown','unchanged']) test('Import UI: nonfresh comparison stops before preview / ' + kind, async () => {
  const f = importFixture(); await f.ready; const previous = f.state.data.status.checkedAt;
  f.state.changeComparison = value => { if (kind === 'stale') value.checkedAt = f.state.time - 120000; if (kind === 'unknown') { value.state = 'unknown'; value.report = null; } if (kind === 'unchanged') value.checkedAt = previous; };
  await choose(f); assert.equal(requests(f, '/preview').length, 0); assert.equal(f.nodes['import-dialog'].open, false);
});

test('Import UI: locking closes and clears the import dialog without confirming', async () => {
  const f = importFixture(); await choose(f); await f.click('auth-lock'); await f.click('import-yes');
  assert.equal(f.nodes['import-dialog'].open, false);
  for (const key of ['text','scope','devices','effects']) assert.equal(f.nodes['import-' + key].textContent, '');
  assert.equal(requests(f, '/confirm').length, 0);
});

test('Import UI: delayed preview cannot reopen after leaving the tab', async () => {
  const f = importFixture(); let release; f.state.holdPreview = new Promise(resolve => { release = resolve; });
  await choose(f); f.state.tabChange('day'); release(); await flush();
  assert.equal(f.nodes['import-dialog'].open, false); assert.equal(requests(f, '/confirm').length, 0);
});

test('Import progress: spinner survives acceptance, polls GET only and reconciles once after success', async () => {
  const f = importFixture(); await choose(f); await f.click('import-yes');
  assert.equal(f.nodes['import-status'].attributes['aria-busy'], 'true'); assert.equal(f.nodes.refresh.disabled, false);
  assert.ok(buttons(f).filter(button => button.dataset.maintenanceAction === 'import_router').every(button => button.disabled));
  assert.match(f.nodes['import-status'].textContent, /Wartet auf Ausführung/);
  f.state.time += 4999; await f.tick();
  assert.equal(requests(f, '?id=61').length, 0);
  f.state.time++; await f.tick(); assert.equal(requests(f, '?id=61').length, 1);
  assert.equal(requests(f, '?id=61')[0].init.method, 'GET');
  f.state.importJob.status = 'executing'; f.state.time += 5000; await f.tick();
  assert.match(f.nodes['import-status'].textContent, /Änderung wird umgesetzt/);
  f.state.importJob.status = 'succeeded'; f.state.time += 5000; await f.tick(); await f.tick();
  assert.match(f.nodes['import-message'].textContent, /Serverseitiger Abschluss bestätigt/); assert.equal(f.nodes['import-status'].attributes['aria-busy'], 'false');
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 2);
  const done = f.state.requests.length; await f.tick(); await f.tick(); assert.equal(f.state.requests.length, done);
  assert.equal(requests(f, '/preview').length, 1); assert.equal(requests(f, '/confirm').length, 1);
});

test('Import progress: manual router refresh reads pending import without sending a second import', async () => {
  const f = importFixture(); await choose(f); await f.click('import-yes');
  assert.equal(f.nodes.refresh.disabled,false); await f.click('refresh');
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,2);
  assert.equal(requests(f,'/preview').length,1); assert.equal(requests(f,'/confirm').length,1);
  assert.equal(f.state.importJob.status,'execution_pending'); assert.equal(f.nodes.refresh.disabled,false);
  assert.ok(buttons(f).filter(button => button.dataset.maintenanceAction === 'import_router').every(button => button.disabled));
});
for (const mode of ['hidden','locked','deadline','status-error']) test('Import progress: bounded observation never replays writes / ' + mode, async () => {
  const f = importFixture(); await choose(f); await f.click('import-yes');
  const normal = f.state.handler;
  if (mode === 'hidden') f.state.hide();
  if (mode === 'locked') await f.click('auth-lock');
  if (mode === 'status-error') f.state.handler = async (url, init) => url === base + '?id=61' ? { ok: false, status: 503, async json() { return { error: 'PRIVATE_PROGRESS_FAILURE' }; } } : normal(url, init);
  f.state.time += mode === 'deadline' ? 120001 : 5000; await f.tick(); await f.tick();
  if (mode === 'status-error') { assert.equal(requests(f, '?id=61').length, 1); f.state.time += 10000; await f.tick(); assert.equal(requests(f, '?id=61').length, 1); }
  else assert.equal(requests(f, '?id=61').length, 0);
  if (mode === 'deadline') { assert.match(f.nodes['import-message'].textContent, /Statusprüfung pausiert/); assert.equal(f.nodes['import-status'].attributes['aria-busy'], 'false'); }
  assert.equal(requests(f, '/preview').length, 1); assert.equal(requests(f, '/confirm').length, 1);
  assert.doesNotMatch(f.nodes['import-message'].textContent, /PRIVATE_|Serverseitiger Abschluss bestätigt/);
});

test('Import UI: manual status loading remains available before the next automatic poll', async () => {
  const f = importFixture(); await choose(f); await f.click('import-yes');
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 1);
  const before = f.state.requests.length;
  f.state.importJob = { ...f.state.importJob, status: 'succeeded' }; await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.state.requests.length, before);
  await f.click('import-status');
  assert.match(f.nodes['import-message'].textContent, /Serverseitiger Abschluss bestätigt/);
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 1);
  await f.click('refresh');
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 2);
  assert.equal(requests(f, '/confirm').length, 1); assert.equal(requests(f, '/preview').length, 1);
  assert.ok(f.state.requests.some(value => value.url === base + '?id=61' && value.init.method === 'GET'));
});
