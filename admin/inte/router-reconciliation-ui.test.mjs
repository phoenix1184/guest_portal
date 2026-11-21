import { readServerSource } from './server-source.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Script } from 'node:vm';
import { routerReconciliationMarkup, routerReconciliationBrowserScript } from '../dist/admin-prod-src-router-reconciliation-ui.js';
import { normalizeBatchSelection, summarizeBatch, recoveryChoices } from '../dist/admin-prod-src-router-batch-state.js';
import { adminI18n } from './i18n-test-globals.mjs';

const batchTargets = [1,2].map(registrationId => ({ kind: 'registration', registrationId }));
for (const action of ['adopt_router','restore_router','delete_database','delete_router','delete_guest','import_router']) test('Batch selection: detached, bounded exact targets / ' + action, () => {
  const selected = action === 'delete_router' ? [{ kind: 'router', username: 'guest-1-1-abcdef12' }, { kind: 'router', username: 'guest-2-2-abcdef12' }] : batchTargets;
  const input = structuredClone(selected).reverse(), before = structuredClone(input);
  const result = normalizeBatchSelection(action, input);
  assert.deepEqual(result, selected); assert.deepEqual(input, before); assert.notEqual(result[0], input[1]);
  if (action !== 'delete_router') assert.equal(normalizeBatchSelection(action, Array.from({ length: 25 }, (_, index) => ({ kind: 'registration', registrationId: index + 1 }))).length, 25);
});
test('Batch selection: malformed, duplicate, excessive and foreign-scope targets reject', () => {
  for (const input of [null, {}, [], [null], [{ kind: 'registration', registrationId: 0 }], [{ kind: 'registration', registrationId: '1' }], [batchTargets[0],batchTargets[0]], Array.from({ length: 26 }, (_, index) => ({ kind: 'registration', registrationId: index + 1 }))]) assert.throws(() => normalizeBatchSelection('delete_guest', input));
  assert.throws(() => normalizeBatchSelection('delete_router', batchTargets));
  assert.throws(() => normalizeBatchSelection('delete_guest', [{ ...batchTargets[0], username: 'guest-1-1-abcdef12' }]));
  for (const username of ['default','guest-0-1-abcdef12','guest-1-2147483648-abcdef12']) assert.throws(() => normalizeBatchSelection('delete_router', [{ kind: 'router', username }]));
  assert.throws(() => normalizeBatchSelection('unsupported', batchTargets));
});
for (const [values, expected] of [[['succeeded','succeeded'],'succeeded'], [['succeeded','failed'],'partial_success'], [['succeeded','cancelled'],'partial_success'], [['succeeded','unknown'],'needs_review'], [['succeeded','needs_review'],'needs_review'], [['succeeded','pending'],'in_progress'], [['failed','running'],'in_progress'], [['failed','failed'],'failed'], [['cancelled','cancelled'],'cancelled']]) test('Batch summary: exact per-target outcome / ' + values.join('/'), () => {
  const receipts = values.map((outcome, index) => ({ targetKey: 'registration:' + (index + 1), outcome }));
  const result = summarizeBatch('delete_guest', batchTargets, receipts);
  assert.equal(result.status, expected); assert.deepEqual(result.items.map(item => item.outcome), values);
  assert.equal(Object.values(result.counts).reduce((sum, count) => sum + count, 0), 2);
});
test('Batch summary: absent receipts stay unknown; foreign, duplicate or invalid receipts reject', () => {
  assert.equal(summarizeBatch('delete_guest', batchTargets, []).counts.unknown, 2);
  for (const receipts of [[{ targetKey: 'registration:3', outcome: 'succeeded' }], [{ targetKey: 'registration:1', outcome: 'unsupported' }], [{ targetKey: 'registration:1', outcome: 'succeeded' }, { targetKey: 'registration:1', outcome: 'succeeded' }]]) assert.throws(() => summarizeBatch('delete_guest', batchTargets, receipts));
});
test('Batch recovery: all 32 evidence combinations preserve successful work and block unsafe retries', () => {
  for (let bits = 0; bits < 32; bits++) {
    const evidence = { activeClaim: !!(bits & 1), freshInventory: !!(bits & 2), outcomeKnown: !!(bits & 4), retrySafe: !!(bits & 8), approvalCurrent: !!(bits & 16) };
    for (const outcome of ['unknown','pending','running','succeeded','failed','needs_review','cancelled']) {
      const choices = recoveryChoices(outcome, evidence);
      assert.equal(choices[0], 'check_status');
      if (outcome === 'succeeded') assert.deepEqual(choices, ['check_status']);
      if (evidence.activeClaim || !evidence.freshInventory || !evidence.outcomeKnown || outcome === 'unknown') assert.equal(choices.includes('prepare_new_plan'), false);
      assert.equal(choices.includes('retry_open_steps'), outcome === 'failed' && !evidence.activeClaim && evidence.freshInventory && evidence.outcomeKnown && evidence.retrySafe && evidence.approvalCurrent);
    }
  }
  assert.throws(() => recoveryChoices('failed', { activeClaim: false }));
});

const markup = routerReconciliationMarkup();
const code = routerReconciliationBrowserScript();
const endpoint = '/api/maintenance/router-reconciliation';
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = data => ({ ok: true, async json() { return structuredClone(data); } });
function payload(changes = {}) {
  return { enabled: true, warning: null, status: { state: 'differences', reason: null,
    checkedAt: 1000000, lastSuccessfulAt: 1000000, checking: false,
    report: { rows: [{ reference: { username: 'guest-2-24-abcdef12', registrationId: 2, deviceId: 24 },
      users: [], sessions: [], cookies: [], issues: ['router_user_missing'] }],
      orphans: [{ username: 'guest-3-25-deadbeef', users: [{ id: '*3', username: 'guest-3-25-deadbeef' }],
        sessions: [], cookies: [], issues: ['database_reference_missing'] }] }, ...changes } };
}
class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.parentElement = null;
    this.dataset = {}; this.children = []; this.listeners = {}; this.attributes = {};
    this.disabled = false; this.hidden = false; this.open = false; this.value = '';
    this.text = '';
  }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  set innerHTML(_value) { throw new Error('UI must render literal text, never HTML'); }
  append(...children) {
    for (const child of children) {
      if (child.parentElement) {
        const siblings = child.parentElement.children;
        siblings.splice(siblings.indexOf(child), 1);
      }
      child.parentElement = this; this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentElement = null;
    this.text = ''; this.children = []; this.append(...children);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = String(value);
  }
  addEventListener(name, callback) { (this.listeners[name] ??= []).push(callback); }
  matches(selector) {
    if (selector.startsWith('.')) return String(this.className || '').split(/\s+/).includes(selector.slice(1));
    const tag = /^[a-z][a-z0-9-]*/i.exec(selector)?.[0];
    if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    const attributes = [...selector.matchAll(/\[([a-z0-9-]+)\]/gi)];
    if (!tag && !attributes.length) throw new Error('Unsupported fixture selector: ' + selector);
    return attributes.every(([,name]) => name === 'open' ? this.open : Object.hasOwn(this.attributes, name) ||
      name.startsWith('data-') && Object.hasOwn(this.dataset, name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())));
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  emit(name, event = { preventDefault() {} }) {
    for (const callback of this.listeners[name] ?? []) callback(event);
    if (typeof this['on' + name] === 'function') this['on' + name](event);
  }
}
function fixture(options = {}) {
  const nodes = Object.fromEntries(['status-load', 'refresh', 'status', 'warning', 'times', 'summary', 'issues',
    'auth-status', 'auth-form', 'auth-password', 'auth-unlock', 'auth-lock', 'auth-login', 'router-workspace',
    'auth-controls', 'auth-expiry'].map(key => [key, new Element()]));
  nodes['router-workspace'].hidden = true;
  nodes['auth-login'].hidden = false;
  nodes['auth-controls'].hidden = true;
  nodes['auth-lock'].hidden = true;
  nodes.refresh.disabled = true; nodes.warning.hidden = true;
  const panel = new Element();
  panel.querySelector = selector => selector === '[data-superadmin-login]' ? nodes['auth-login']
    : selector === '[data-router-workspace]' ? nodes['router-workspace']
    : selector === '[data-superadmin-controls]' ? nodes['auth-controls']
    : selector === '[data-superadmin-expiry]' ? nodes['auth-expiry']
    : selector.startsWith('[data-superadmin-') ? nodes['auth-' + selector.slice('[data-superadmin-'.length, -1)] ?? null
    : nodes[selector.slice('[data-router-'.length, -1)] ?? null;
  const state = { data: payload(), requests: [], authRequests: [], intervals: [], deadlines: [], confirmations: [],
    confirm: true, active: true, list: { hidden: false }, handler: null, authHandler: null,
    time: Date.now(), elevationEnabled: options.enabled ?? true, elevated: options.elevated ?? true };
  state.expiresAt = state.time + 600000;
  panel.closest = selector => selector === '[data-history-panel]'
    ? { classList: { contains: name => name === 'active' && state.active } } : state.list;
  const document = { hidden: false,
    querySelector: selector => selector === '[data-router-reconciliation]' && !options.absent ? panel : null,
    createElement: tag => {
      assert.ok(['ul', 'li', 'span', 'section', 'label', 'input', 'div', 'p', 'article', 'details', 'summary', 'button', 'option'].includes(tag), 'Unexpected element: ' + tag);
      return new Element(tag);
    } };
  const fetch = async (url, init) => {
    if (url.startsWith('/api/maintenance/godmode')) {
      state.authRequests.push({ url, init });
      if (state.authHandler) return await state.authHandler(url, init);
      if (url.endsWith('/unlock')) {
        state.elevated = true; state.expiresAt = state.time + 600000;
        return response({ status: 'unlocked', expiresAt: state.expiresAt });
      }
      if (url.endsWith('/lock')) { state.elevated = false; return response({ status: 'locked' }); }
      const active = state.elevationEnabled && state.elevated && state.time < state.expiresAt;
      return response({ enabled: state.elevationEnabled, active, expiresAt: active ? state.expiresAt : null });
    }
    state.requests.push({ url, init });
    return state.handler ? await state.handler(url, init) : response(state.data);
  };
  const window = { GUEST_ADMIN_CONFIG: globalThis.GUEST_ADMIN_CONFIG, confirm(message) { state.confirmations.push(message); return state.confirm; },
    setInterval(callback, delay) { state.intervals.push({ callback, delay }); return state.intervals.length; } };
  const signal = { timeout(delay) { state.deadlines.push(delay); return { fixtureTimeout: delay }; } };
  class Clock extends Date { static now() { return state.time; } }
  const initialize = () => new Function('document', 'fetch', 'window', 'AbortSignal', 'Date', 'crypto', code)(
    document, fetch, window, signal, Clock, { randomUUID: () => '11111111-1111-4111-8111-111111111111' });
  options.setup?.({ nodes, panel, state, document, window });
  initialize();
  const ready = flush().then(() => {
    state.startupRequests = [...state.requests]; state.startupAuthRequests = [...state.authRequests];
    state.requests.length = 0; state.authRequests.length = 0; state.deadlines.length = 0;
  });
  return { state, panel, nodes, document, initialize, ready,
    async click(key) { await ready; nodes[key].emit('click'); await flush(); },
    async submit(password) { await ready; nodes['auth-password'].value = password; nodes['auth-form'].emit('submit'); await flush(); },
    async open() { await ready; panel.open = true; panel.emit('toggle'); await flush(); },
    async tick() { await ready; for (const timer of state.intervals) timer.callback(); await flush(); } };
}

test('Router cards: preview targets only the selected router account and never confirms deletion', async () => {
  const base = '/api/maintenance/router-cleanup';
  const walk = node => node.children.flatMap(child => [child, ...walk(child)]);
  const f = fixture({ setup({ nodes, panel, state, document }) {
    const area = new Element(), expert = new Element(), lookup = panel.querySelector;
    const controls = Object.fromEntries(['target', 'preview', 'status-load', 'confirm-name', 'confirm', 'cancel', 'message', 'entries'].map(key => [key, new Element()]));
    area.querySelector = selector => controls[selector.slice('[data-cleanup-'.length, -1)];
    area.scrollIntoView = () => { state.scrolled = true; };
    panel.querySelector = selector => selector === '[data-router-cleanup]' ? area : selector === '[data-router-expert]' ? expert : lookup(selector);
    document.createElement = tag => new Element(tag);
    const username = 'guest-3-25-deadbeef';
    state.data.status.report = { rows: [], orphans: [{ username, issues: ['database_reference_missing'], users: [{ id: '*3', username }], sessions: [], cookies: [] }] };
    state.expert = expert;
    state.handler = async (url, init) => {
      if (url === base + '/preview') {
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['X-Guest-Admin-Action'], 'preview-router-cleanup');
        assert.deepEqual(JSON.parse(init.body), { requestId: '11111111-1111-4111-8111-111111111111', username });
      }
      return url.startsWith(base) ? response({ job: null }) : response(state.data);
    };
  } });
  await f.ready;
  const buttons = f.nodes.issues.querySelectorAll('[data-cleanup-row-preview]');
  assert.equal(buttons.length, 1); assert.equal(buttons[0].disabled, false);
  assert.equal(buttons[0].textContent, 'Nur Router löschen');
  assert.doesNotMatch(f.nodes.issues.textContent, /Nur die bezeichneten Routereinträge werden entfernt\. Gastdaten bleiben erhalten\./);
  assert.match(markup, /<dialog data-cleanup-dialog[\s\S]*?Gastdaten und Zugangsstatus in der Datenbank bleiben unverändert[\s\S]*?<\/dialog>/);
  assert.equal(buttons[0].parentElement.hidden, true);
  const selection = f.nodes.issues.querySelector('[data-router-selection]');
  selection.checked = true; selection.emit('change');
  assert.equal(buttons[0].parentElement.hidden, false);
  buttons[0].emit('click'); await flush();
  assert.equal(f.state.expert.open, true); assert.equal(f.state.scrolled, true);
  assert.equal(f.state.requests.filter(request => request.url === base + '/preview').length, 1);
  assert.equal(f.state.requests.filter(request => request.url.endsWith('/confirm')).length, 0);
  await f.tick();
  assert.equal(f.state.requests.filter(request => request.url === base + '/preview').length, 1);
});

const takeoverEndpoint = '/api/maintenance/guest-deletion-takeover';
function takeoverFixture(cards = true) {
  return fixture({ setup({ nodes, panel, state, document, window }) {
    for (const key of ['registration', 'confirm-text', 'phrase', 'message', 'entries', 'dialog', 'dialog-text', 'yes', 'no']) nodes['takeover-' + key] = new Element();
    const area = new Element(), lookup = panel.querySelector;
    area.querySelector = selector => nodes[selector.slice(6, -1)] ?? null;
    panel.querySelector = selector => selector === '[data-guest-deletion-takeover]' ? area : lookup(selector);
    panel.closest = selector => selector === '[data-router-panel]' ? { classList: { contains: name => name === 'active' && state.active } } : null;
    const listeners = {};
    document.addEventListener = (name, callback) => { (listeners[name] ??= []).push(callback); };
    state.tabChange = tab => { state.active = tab === 'router'; for (const callback of listeners['guest-admin-tabchange'] ?? []) callback({ detail: { tab } }); };
    state.timeouts = [];
    window.setTimeout = (callback, delay) => { state.timeouts.push({ callback, delay }); return state.timeouts.length; };
    state.job = null;
    if (cards) {
      nodes.view = new Element();
      nodes.view.value = 'all';
      const cleanup = new Element(), lookupCards = panel.querySelector;
      const controls = Object.fromEntries(['target', 'preview', 'status-load', 'confirm-name', 'confirm', 'cancel', 'message', 'entries'].map(key => [key, new Element()]));
      cleanup.querySelector = selector => controls[selector.slice('[data-cleanup-'.length, -1)];
      cleanup.scrollIntoView = () => {};
      panel.querySelector = selector => selector === '[data-router-cleanup]' ? cleanup : lookupCards(selector);
      document.createElement = tag => new Element(tag);
      const username = 'guest-3-25-deadbeef';
      state.data.status.report = { rows: [{ reference: { username, registrationId: 3, deviceId: 25, expectedPresence: 'absent' },
        users: [], sessions: [], cookies: [], issues: ['unexpected_router_presence'] }], orphans: [] };
    }
    state.handler = async (url, init) => {
      if (cards && url.startsWith('/api/maintenance/router-cleanup')) return response({ job: null });
      if (!url.startsWith(takeoverEndpoint)) return response(state.data);
      if (url.endsWith('/preview')) {
        if (state.previewRejected) return { ok: false, status: 409, async json() { return { error: 'Aktiver Worker; keine Übernahme bestätigt.' }; } };
        assert.deepEqual(JSON.parse(init.body), { requestId: '11111111-1111-4111-8111-111111111111', registrationId: 3 });
        state.job = { id: '31', registrationId: 3, status: 'awaiting_confirmation', confirmed: false,
          canConfirm: true, expiresAt: state.time + 60000, digest: 'ab'.repeat(32), deviceIds: [25],
          confirmationText: 'REGISTRIERUNG 3 ENDGÜLTIG LÖSCHEN',
          preview: { users: [{ id: '*3', username: 'guest-3-25-deadbeef' }], sessions: [], cookies: [] }, result: null, errorCode: null };
      }
      if (url.endsWith('/confirm')) {
        assert.deepEqual(JSON.parse(init.body), { id: '31', registrationId: 3, digest: 'ab'.repeat(32),
          confirmationText: 'REGISTRIERUNG 3 ENDGÜLTIG LÖSCHEN', confirmed: true });
        state.job = { ...state.job, status: 'execution_pending', confirmed: true, canConfirm: false, preview: null };
        if (state.loseConfirmationResponse) throw new Error('PRIVATE_CONFIRMATION_RESPONSE_LOST');
      }
      return response({ job: state.job });
    };
  } });
}
async function chooseTakeover(f) {
  await f.ready;
  if (!f.selectedTakeoverButton) {
    const selection = f.nodes.issues.querySelector('[data-router-selection]');
    assert.ok(selection); selection.checked = true; selection.emit('change');
    f.selectedTakeoverButton = f.nodes.issues.querySelector('[data-takeover-row]');
    assert.ok(f.selectedTakeoverButton);
    assert.equal(f.selectedTakeoverButton.disabled, false);
    assert.equal(f.selectedTakeoverButton.parentElement.hidden, false);
  }
  f.selectedTakeoverButton.emit('click'); await flush();
}
async function settledTakeoverFixture(changes = {}) {
  const f = takeoverFixture(); await f.ready;
  await chooseTakeover(f); await f.click('takeover-yes');
  f.state.job = { ...f.state.job, status: 'succeeded', canConfirm: false, preview: null, result: { devicesRemoved: 1 }, ...changes };
  await f.click('status-load'); return f;
}

function cleanupResultFixture(changes = {}) {
  return fixture({ setup({ nodes, panel, state, document }) {
    const area = new Element(), lookup = panel.querySelector;
    const controls = Object.fromEntries(['target', 'preview', 'status-load', 'confirm-name', 'confirm', 'cancel', 'message', 'entries'].map(key => [key, new Element()]));
    area.querySelector = selector => controls[selector.slice('[data-cleanup-'.length, -1)];
    nodes['cleanup-live'] = new Element();
    panel.querySelector = selector => selector === '[data-router-cleanup]' ? area : selector === '[data-cleanup-live-status]' ? nodes['cleanup-live'] : lookup(selector);
    panel.closest = selector => selector === '[data-router-panel]' ? { classList: { contains: name => name === 'active' && state.active } } : null;
    document.createElement = tag => new Element(tag);
    state.cleanupJob = { id: '11111111-1111-4111-8111-111111111111', username: 'guest-3-25-deadbeef', status: 'succeeded', result: { removed: 1, auditConfirmed: true }, ...changes };
    state.data.status.state = 'aligned'; state.data.status.report = { rows: [], orphans: [] };
    state.handler = async url => url.startsWith('/api/maintenance/router-cleanup') ? response({ job: state.cleanupJob }) : response(state.data);
  } });
}

const takeoverConfirmations = f => f.state.requests.filter(request => request.url === takeoverEndpoint + '/confirm');
for (const choice of ['yes', 'no', 'escape', 'expired', 'leave', 'lost-response']) test('Takeover UI: registration 3 reaches real dialog without typing; ' + choice, async () => {
  const f = takeoverFixture(); await f.open();
  await chooseTakeover(f);
  assert.equal(f.nodes['takeover-dialog'].open, true, f.nodes['takeover-message'].textContent);
  assert.match(f.nodes['takeover-dialog-text'].textContent, /GESAMTE Registrierung #3/);
  assert.match(f.nodes['takeover-dialog-text'].textContent, /1 Gerät/);
  assert.equal(f.nodes['takeover-confirm-text'].value, '');
  assert.equal(f.nodes['takeover-yes'].disabled, false);
  assert.equal(takeoverConfirmations(f).length, 0);
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length, 1);
  if (choice === 'escape') { f.nodes['takeover-dialog'].oncancel({ preventDefault() {} }); await flush(); }
  else if (choice === 'leave') { f.state.tabChange('day'); await flush(); }
  else if (choice === 'expired') {
    f.state.time += 120000; await f.tick();
    assert.equal(f.nodes['takeover-yes'].disabled, true);
    await f.click('takeover-yes'); assert.equal(takeoverConfirmations(f).length, 0);
    await f.click('takeover-no');
  } else {
    f.state.loseConfirmationResponse = choice === 'lost-response';
    await f.click(choice === 'no' ? 'takeover-no' : 'takeover-yes');
  }
  assert.equal(f.nodes['takeover-dialog'].open, false);
  const accepted = ['yes', 'lost-response'].includes(choice);
  assert.equal(takeoverConfirmations(f).length, accepted ? 1 : 0);
  if (accepted) {
    const request = takeoverConfirmations(f)[0];
    assert.equal(request.init.method, 'POST');
    assert.equal(request.init.headers['X-Guest-Admin-Action'], 'confirm-guest-deletion-takeover');
    assert.deepEqual(JSON.parse(request.init.body), { id: '31', registrationId: 3, digest: 'ab'.repeat(32),
      confirmationText: 'REGISTRIERUNG 3 ENDGÜLTIG LÖSCHEN', confirmed: true });
    assert.equal(f.state.job.confirmed, true);
  }
  if (choice === 'yes') {
    f.state.job = { ...f.state.job, status: 'succeeded', digest: null, deviceIds: [], result: { devicesRemoved: 1 } };
    await f.click('status-load');
    await f.click('refresh');
    assert.match(f.nodes['takeover-message'].textContent, /Datenbankabschluss bestätigt/);
    assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length, 2);
  } else { await f.tick(); await f.tick(); }
  assert.equal(takeoverConfirmations(f).length, accepted ? 1 : 0, 'Polling must never replay deletion');
  assert.equal(f.state.requests.filter(request => request.url === takeoverEndpoint + '/preview').length, 1);
  assert.equal(f.nodes['takeover-message'].textContent.includes('PRIVATE_'), false);
});

for (const choice of ['yes', 'no']) test('Takeover card: selected registration reaches confirmation; ' + choice, async () => {
  const f = takeoverFixture(true); await f.ready;
  const buttons = f.nodes.issues.querySelectorAll('[data-takeover-row]');
  assert.equal(buttons.length, 1); assert.equal(buttons[0].hidden, false); assert.equal(buttons[0].disabled, false);
  assert.equal(f.nodes['takeover-registration'].value, '');
  assert.equal(buttons[0].parentElement.hidden, true);
  const selection = f.nodes.issues.querySelector('[data-router-selection]');
  selection.checked = true; selection.emit('change');
  assert.equal(buttons[0].parentElement.hidden, false);
  buttons[0].emit('click'); await flush();
  assert.equal(f.nodes['takeover-registration'].value, '3');
  assert.equal(f.nodes['takeover-dialog'].open, true);
  assert.match(f.nodes['takeover-dialog-text'].textContent, /GESAMTE Registrierung #3/);
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length, 1);
  assert.equal(f.state.requests.filter(request => request.url === takeoverEndpoint + '/preview').length, 1);
  assert.equal(takeoverConfirmations(f).length, 0);
  await f.click('takeover-' + choice);
  assert.equal(f.nodes['takeover-dialog'].open, false);
  assert.equal(takeoverConfirmations(f).length, choice === 'yes' ? 1 : 0);
  if (choice === 'yes') assert.equal(JSON.parse(takeoverConfirmations(f)[0].init.body).registrationId, 3);
  await f.tick(); await f.tick();
  assert.equal(takeoverConfirmations(f).length, choice === 'yes' ? 1 : 0);
  assert.equal(f.state.requests.filter(request => request.url.startsWith('/api/maintenance/router-cleanup') && request.init.method === 'POST').length, 0);
});

test('Takeover result: cached status and unchanged reports retain success; a newer completed comparison clears only the local receipt', async () => {
  const f = await settledTakeoverFixture();
  assert.match(f.nodes['takeover-message'].textContent, /Datenbankabschluss bestätigt/);
  await f.click('status-load');
  assert.match(f.nodes['takeover-message'].textContent, /Datenbankabschluss bestätigt/);
  await f.click('refresh');
  assert.match(f.nodes['takeover-message'].textContent, /Datenbankabschluss bestätigt/);
  f.state.data.status.checkedAt++;
  await f.click('refresh');
  assert.equal(f.nodes['takeover-message'].textContent, '');
  assert.equal(f.nodes['takeover-registration'].value, '');
  assert.equal(f.state.job.status, 'succeeded');
  const before = f.state.requests.length; f.state.job = null;
  await f.click('status-load');
  assert.equal(f.state.requests.slice(before).filter(request => request.url.startsWith(takeoverEndpoint + '?id=')).length, 0);
  assert.equal(takeoverConfirmations(f).length, 1);
});

for (const changes of [{ status: 'execution_pending' }, { status: 'executing' }, { status: 'needs_review' }, { status: 'expired' }, { errorCode: 'AUDIT_FAILURE' }]) test('Takeover result: unresolved or diagnostic state survives comparison ' + JSON.stringify(changes), async () => {
  const f = await settledTakeoverFixture(changes);
  const message = f.nodes['takeover-message'].textContent;
  f.state.data.status.checkedAt++;
  await f.click('refresh');
  assert.equal(f.nodes['takeover-message'].textContent, message);
  assert.equal(takeoverConfirmations(f).length, 1);
});

for (const state of ['unknown', 'stale', 'needs_review', 'in_progress']) test('Takeover result: nonfinal or unconfirmed comparison retains receipt ' + state, async () => {
  const f = await settledTakeoverFixture();
  const message = f.nodes['takeover-message'].textContent;
  f.state.data.status.state = state; f.state.data.status.checkedAt++;
  if (['unknown', 'stale'].includes(state)) f.state.data.status.report = null;
  await f.click('refresh');
  assert.equal(f.nodes['takeover-message'].textContent, message);
  assert.equal(takeoverConfirmations(f).length, 1);
});

test('Takeover UI: rejected preview cannot open confirmation or send deletion', async () => {
  const f = takeoverFixture(); await f.open(); f.state.previewRejected = true;
  await chooseTakeover(f);
  assert.equal(f.nodes['takeover-dialog'].open, false);
  assert.match(f.nodes['takeover-message'].textContent, /Aktiver Worker/);
  assert.equal(takeoverConfirmations(f).length, 0);
});
test('Takeover UI: waits for completed reconciliation before requesting a preview', async () => {
  const f = takeoverFixture(); await f.open();
  const normal = f.state.handler;
  f.state.handler = async (url, init) => url === endpoint + '/refresh'
    ? response(payload({ checking: true })) : normal(url, init);
  await chooseTakeover(f); await chooseTakeover(f);
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length, 1);
  assert.equal(f.state.requests.filter(request => request.url.endsWith('/preview')).length, 0);
  assert.equal(f.nodes['takeover-dialog'].open, false);
  assert.equal(f.state.timeouts.length, 1); f.state.timeouts.shift().callback(); await flush();
  assert.equal(f.nodes['takeover-dialog'].open, true);
  assert.equal(f.state.requests.filter(request => request.url.endsWith('/preview')).length, 1);
  await f.click('takeover-no'); assert.equal(takeoverConfirmations(f).length, 0);
});

test('Failed preview: cached or unchanged reports retain the error; newer confirmed absence clears only the local message', async () => {
  const f = cleanupResultFixture({ status: 'failed', result: null, errorCode: 'CLEANUP_OPERATION_IN_PROGRESS' }); await f.ready;
  f.state.data.status.observations = [];
  const message = f.nodes['cleanup-live'].textContent;
  await f.click('status-load');
  assert.equal(f.nodes['cleanup-live'].textContent, message);
  await f.click('refresh');
  assert.equal(f.nodes['cleanup-live'].textContent, message);
  f.state.data.status.checkedAt++;
  await f.click('refresh');
  assert.equal(f.nodes['cleanup-live'].hidden, true);
  assert.equal(f.nodes['cleanup-live'].textContent, '');
  assert.equal(f.state.cleanupJob.status, 'failed');
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST' && request.url !== endpoint + '/refresh').length, 0);
});

for (const kind of ['matching_absence', 'user_remains', 'session_remains', 'cookie_remains', 'account_expected', 'ambiguous', 'incomplete_lists', 'missing_observations', 'other_device_pending', 'review', 'unresolved', 'unknown', 'stale', 'nonfinal']) test('Failed preview: target-specific retirement ' + kind, async () => {
  const f = cleanupResultFixture({ status: 'failed', result: null, errorCode: 'CLEANUP_OPERATION_IN_PROGRESS' }); await f.ready;
  const message = f.nodes['cleanup-live'].textContent;
  const reference = { registrationId: 3, deviceId: 25, username: 'guest-3-25-deadbeef', expectedPresence: 'absent' };
  const row = { reference, users: [], sessions: [], cookies: [], issues: [] };
  const status = f.state.data.status;
  status.observations = []; status.report = { rows: [row], orphans: [] }; status.state = 'aligned'; status.checkedAt++;
  if (kind === 'user_remains') { row.users = [{ id: '*3', username: reference.username }]; row.issues = ['unexpected_router_presence']; status.state = 'differences'; }
  if (kind === 'session_remains') { row.sessions = [{ id: '*3', username: reference.username }]; row.issues = ['unexpected_router_presence']; status.state = 'differences'; }
  if (kind === 'cookie_remains') { row.cookies = [{ id: '*3', username: reference.username }]; row.issues = ['unexpected_router_presence']; status.state = 'differences'; }
  if (kind === 'account_expected') { reference.expectedPresence = 'present'; row.issues = ['router_user_missing']; status.state = 'differences'; }
  if (kind === 'ambiguous') { row.issues = ['conflicting_database_reference']; status.state = 'differences'; }
  if (kind === 'incomplete_lists') delete row.cookies;
  if (kind === 'missing_observations') delete status.observations;
  if (kind === 'nonfinal') status.state = 'in_progress';
  if (['unknown', 'stale'].includes(kind)) status.state = kind;
  if (['other_device_pending', 'review', 'unresolved'].includes(kind)) {
    const observedReference = kind === 'other_device_pending' ? { ...reference, deviceId: 26, username: 'guest-3-26-deadbeef' } : reference;
    status.observations = [{ reference: observedReference, source: 'revocation', operationStatus: kind === 'review' ? 'needs_review' : kind === 'unresolved' ? 'waiting_for_review' : 'pending', inProgress: kind === 'other_device_pending', requiresReview: kind === 'review' }];
  }
  await f.click('refresh');
  const cleared = kind === 'matching_absence';
  assert.equal(f.nodes['cleanup-live'].hidden, cleared, kind);
  assert.equal(f.nodes['cleanup-live'].textContent, cleared ? '' : message, kind);
  assert.equal(f.state.cleanupJob.status, 'failed');
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST' && request.url !== endpoint + '/refresh').length, 0);
});

test('Router cleanup result: success schedules read-only reconciliation and clears the local receipt after a newer report', async () => {
  const f = cleanupResultFixture(); await f.ready;
  assert.equal(f.nodes['cleanup-live'].hidden, false);
  assert.match(f.nodes['cleanup-live'].textContent, /Router-Bereinigung bestätigt/);
  f.state.data.status.checkedAt++;
  await f.click('refresh');
  assert.equal(f.nodes['cleanup-live'].hidden, true);
  assert.equal(f.nodes['cleanup-live'].textContent, '');
  assert.equal(f.state.cleanupJob.status, 'succeeded');
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length, 1);
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST' && request.url !== endpoint + '/refresh').length, 0);
});

for (const changes of [{ status: 'needs_review' }, { status: 'executing' }, { status: 'failed' }, { result: { removed: 1, auditConfirmed: false } }]) test('Router cleanup result: unresolved state and unconfirmed audit stay visible ' + JSON.stringify(changes), async () => {
  const f = cleanupResultFixture(changes); await f.ready;
  const message = f.nodes['cleanup-live'].textContent; f.state.data.status.checkedAt++;
  await f.click('refresh');
  assert.equal(f.nodes['cleanup-live'].hidden, false);
  assert.equal(f.nodes['cleanup-live'].textContent, message);
});

test('Router cleanup UI: hidden state survives elevation and cancellation stays in the shared dialog', async () => {
  const controls = Object.fromEntries(['target','preview','status-load','confirm-name','confirm','cancel','message','entries'].map(key => [key, new Element()]));
  const area = new Element(), dialog = new Element('dialog'), actions = new Element();
  actions.className = 'actions'; dialog.append(actions);
  const dialogControls = Object.fromEntries(['status','entries','yes','no','status-load'].map(key => [key, new Element()]));
  const base = '/api/maintenance/router-cleanup';
  const f = fixture({ elevated: false, setup({ panel, state }) {
    const lookup = panel.querySelector;
    for (const [key, node] of Object.entries(controls)) { node.setAttribute('data-cleanup-' + key, ''); area.append(node); }
    panel.querySelector = selector => selector === '[data-router-cleanup]' ? area : selector === '[data-cleanup-dialog]' ? dialog
      : selector.startsWith('[data-cleanup-dialog-') ? dialogControls[selector.slice('[data-cleanup-dialog-'.length, -1)] ?? null : lookup(selector);
    state.cleanupJob = { id: '11111111-1111-4111-8111-111111111111', username: 'guest-3-25-deadbeef', status: 'awaiting_confirmation', canConfirm: true,
      expiresAt: new Date(state.time + 60000).toISOString(), digest: 'ab'.repeat(32), preview: { users: [{ id: '*3', username: 'guest-3-25-deadbeef' }], sessions: [], cookies: [] } };
    state.handler = async (url, init) => {
      if (!url.startsWith(base)) return response(state.data);
      if (url === base + '/cancel') {
        assert.deepEqual(JSON.parse(init.body), { id: state.cleanupJob.id, confirmed: true });
        assert.equal(init.headers['X-Guest-Admin-Action'], 'cancel-router-cleanup');
        state.cleanupJob = { ...state.cleanupJob, status: 'cancelled', canConfirm: false };
      }
      return response({ job: state.cleanupJob });
    };
  } });
  await f.ready; assert.equal(area.hidden, true); assert.equal(controls.cancel.parentElement, actions);
  await f.submit('UI_TEST_ONLY_PASSWORD'); await f.tick();
  assert.equal(area.hidden, true); assert.equal(f.nodes['router-workspace'].hidden, false);
  controls.confirm.emit('click'); await flush(); assert.equal(dialog.open, true);
  assert.equal(controls.cancel.disabled, false); controls.cancel.emit('click'); await flush();
  assert.equal(f.state.requests.filter(value => value.url === base + '/cancel').length, 1);
  assert.equal(f.state.requests.filter(value => value.url === base + '/confirm' || value.url === base + '/preview').length, 0);
  assert.equal(f.state.cleanupJob.status, 'cancelled'); assert.equal(area.hidden, true);
});

test('Router UI: cleanup state stays hidden and shared dialog controls remain available; takeover manual controls stay removed', () => {
  assert.match(markup, /<div data-router-expert hidden>/);
  assert.match(markup, /<div data-router-workspace hidden>/);
  assert.match(markup, /<section data-router-cleanup hidden aria-hidden="true">/);
  assert.doesNotMatch(markup, /<h3>Gezielte Router-Bereinigung<\/h3>/);
  assert.match(markup, /<div data-takeover-manual hidden aria-hidden="true">/);
  assert.doesNotMatch(markup, /<details[^>]*data-(?:router-expert|takeover-manual)/);
  for (const selector of ['data-cleanup-target', 'data-takeover-registration', 'data-cleanup-dialog aria-labelledby=', 'data-takeover-dialog aria-labelledby=']) {
    assert.ok(markup.includes(selector), selector);
  }
  assert.match(markup, /<div data-takeover-manual hidden[^>]*>[\s\S]*?<\/div>\s*<p data-takeover-message/);
  for (const selector of ['data-takeover-preview', 'data-takeover-status', 'data-takeover-confirm']) {
    assert.equal(markup.includes(' ' + selector + ' '), false, selector);
  }
  for (const selector of ['data-cleanup-preview', 'data-cleanup-status-load', 'data-cleanup-confirm', 'data-cleanup-cancel']) {
    assert.equal((markup.match(new RegExp(' ' + selector + ' disabled>', 'g')) ?? []).length, 1, selector);
  }
  assert.doesNotMatch(code, /routerCleanupUnavailable/);
  assert.match(markup, /<button[^>]*data-cleanup-dialog-status-load[\s>]/);
  assert.ok(markup.indexOf('data-cleanup-dialog aria-labelledby=') < markup.indexOf('<div data-router-expert'));
});

for (const [kind, mode, count] of [
  ['aligned','all',1], ['aligned','aligned',1], ['missing','aligned',0], ['missing','differences',1],
  ['missing','database_only',1], ['aligned','database_only',0], ['incomplete','database_only',0],
  ['sessions','database_only',0], ['cookies','database_only',0], ['incomplete','needs_review',1],
  ['pending','pending',1], ['review','needs_review',1], ['review','aligned',0], ['review','pending',0],
  ['orphan','orphans',1], ['aligned','orphans',0], ['orphan','database_only',0]
]) test('Router views: ' + kind + ' / ' + mode, async () => {
  const f = takeoverFixture(true); await f.ready;
  const row = f.state.data.status.report.rows[0]; row.reference.expectedPresence = 'present'; row.issues = [];
  row.users = kind === 'aligned' || kind === 'orphan' ? [{ id: '*3', username: row.reference.username }] : [];
  if (kind === 'missing') row.issues = ['router_user_missing'];
  if (kind === 'incomplete') delete row.cookies;
  if (kind === 'sessions') row.sessions = [{ id: '*4', username: row.reference.username }];
  if (kind === 'cookies') row.cookies = [{ id: '*5', username: row.reference.username }];
  if (kind === 'pending' || kind === 'review') f.state.data.status.observations = [{ reference: row.reference, source: 'activation', operationStatus: kind === 'pending' ? 'pending' : 'needs_review', inProgress: kind === 'pending', requiresReview: kind === 'review' }];
  if (kind === 'orphan') { row.username = row.reference.username; delete row.reference; f.state.data.status.report = { rows: [], orphans: [row] }; }
  f.nodes.view.value = mode; await f.click('status-load');
  assert.equal(f.nodes.issues.querySelectorAll('[data-router-selection]').length, count);
  assert.equal(f.state.requests.filter(value => value.init.method === 'POST').length, 0);
});

test('Router cards: compact titles, device count, checkbox state and independent collapsed details', async () => {
  const f = takeoverFixture(true); await f.ready;
  const walk = node => node.children.flatMap(child => [child, ...walk(child)]);
  const nodes = () => walk(f.nodes.issues);
  const overview = () => nodes().find(node => node.dataset.routerDetailKey?.endsWith(':overview'));
  const technical = () => nodes().find(node => typeof node.dataset.routerDetailKey === 'string' && !node.dataset.routerDetailKey.endsWith(':overview') && !node.dataset.routerDetailKey.endsWith(':comparison'));
  const selection = f.nodes.issues.querySelector('[data-router-selection]');
  assert.equal(selection.parentElement.children[1].textContent, 'Gast auswählen');
  const title = nodes().find(node => node.className === 'history-card-title');
  assert.equal(title.textContent, 'Gast ohne Namensangabe • Registrierung #3');
  assert.equal(title.parentElement.children[1].textContent, 'Abweichung');
  assert.match(f.nodes.issues.textContent, /1 Gerät\(e\) im Bericht/);
  assert.doesNotMatch(f.nodes.issues.textContent, /Auswahl aufheben/);
  assert.equal(overview().open, false); assert.equal(technical().open, false);
  assert.equal(overview().children[0].textContent, 'Gastdaten');
  assert.doesNotMatch(overview().textContent, /Sollzustand|Routerkonto erwartet|Empfehlung|Datenbankzuordnung/);
  const comparison = nodes().find(node => node.dataset.routerDetailKey?.endsWith(':comparison'));
  assert.equal(comparison.children[0].textContent, 'Abgleich');
  assert.equal(comparison.parentElement, overview().parentElement);
  const siblings = comparison.parentElement.children;
  assert.ok(siblings.indexOf(overview()) < siblings.indexOf(comparison));
  assert.ok(siblings.indexOf(comparison) < siblings.indexOf(technical()));
  assert.match(comparison.textContent, /Routerkonto erwartetNein/);
  assert.match(comparison.textContent, /Routerkonto gefundenNein/);
  assert.match(comparison.textContent, /Ergebnis/);assert.match(comparison.textContent, /Empfehlung/);
  assert.match(technical().textContent, /Sitzungen/);assert.match(technical().textContent, /Cookies/);
  assert.equal(technical().children[0].textContent, 'Technische Details');
  selection.checked = true; selection.emit('change');
  assert.equal(selection.parentElement.children[1].textContent, 'Ausgewählt');
  assert.equal(f.nodes.issues.querySelector('[data-cleanup-row-preview]').textContent, 'Nur Router löschen');
  overview().open = true; await f.click('status-load');
  assert.equal(overview().open, true); assert.equal(technical().open, false);
  assert.equal(f.state.requests.filter(value => value.init.method === 'POST').length, 0);
});

for (const [kind, expected] of [['present','Routerkonto gefunden'], ['absent','Kein Routerkonto gefunden'], ['unknown','Routerkonto: nicht bestätigt'], ['ambiguous','Routerzuordnung prüfen']]) test('Router cards: visible router inventory is distinct from database expectation / ' + kind, async () => {
  const f = takeoverFixture(true); await f.ready;
  const row = f.state.data.status.report.rows[0]; row.reference.expectedPresence = 'present'; row.issues = [];
  row.users = kind === 'present' || kind === 'ambiguous' ? [{ id: '*3', username: row.reference.username }] : [];
  if (kind === 'unknown') delete row.users;
  if (kind === 'ambiguous') row.issues = ['duplicate_router_username'];
  await f.click('status-load');
  const categories = f.nodes.issues.querySelectorAll('.history-card-category');
  assert.ok(categories.some(node => node.textContent.includes(expected)), expected);
  assert.equal(f.state.requests.filter(value => value.init.method === 'POST').length, 0);
});

for (const [fullName,hostGuestName,expectedName] of [['Anna Müller','Mama','Anna Müller / Mama'],['Anna Müller','Anna Müller','Anna Müller'],[null,'Mama','Mama'],['Anna Müller',null,'Anna Müller']]) test('Router cards: equal name fields without duplicate guest details / '+JSON.stringify([fullName,hostGuestName]), async () => {
  const f=takeoverFixture(true);await f.ready;const reference=f.state.data.status.report.rows[0].reference;
  f.state.data.status.observations=[{reference,source:'hotspot_login',operationStatus:null,inProgress:false,requiresReview:false,guest:{fullName,hostGuestName,email:'anna@example.test',phone:null,clientMac:null,lastIp:null}}];
  await f.click('status-load');
  const title=f.nodes.issues.querySelector('.history-card-title');assert.equal(title.textContent,expectedName+' • Registrierung #3');
  const overview=f.nodes.issues.querySelectorAll('details').find(node=>node.dataset.routerDetailKey?.endsWith(':overview'));
  assert.match(overview.textContent,/E-Mailanna@example.test/);assert.equal(overview.textContent.includes(expectedName),false);
  assert.equal(f.state.requests.filter(request=>request.init.method==='POST').length,0);
});

test('Router UI: comparison status and timestamps follow the refresh button', () => {
  assert.ok(markup.indexOf('data-router-refresh') < markup.indexOf('data-router-status role='));
  assert.ok(markup.indexOf('data-router-status role=') < markup.indexOf('data-router-times'));
});

test('Router UI: markup, generated syntax and initialization are safe, idle and idempotent', async () => {
  assert.doesNotThrow(() => new Script(code));
  assert.match(markup, /data-router-refresh disabled/);
  assert.equal(markup.includes('<details class="card" data-router-reconciliation'), false);
  assert.equal((markup.match(/data-superadmin-login/g) ?? []).length, 1);
  assert.equal((markup.match(/data-router-workspace/g) ?? []).length, 1);
  assert.equal(markup.indexOf('data-superadmin-login') < markup.indexOf('data-router-workspace'), true);
  assert.equal((markup.match(/data-superadmin-lock/g) ?? []).length, 1);
  assert.equal(/<script\b|\son\w+=/i.test(markup), false);
  for (const key of ['status-load', 'refresh', 'status', 'warning', 'times', 'summary', 'issues']) {
    assert.equal((markup.match(new RegExp('data-router-' + key + '(?=[\\s>])', 'g')) ?? []).length, 1);
  }
  const f = fixture({ elevated: false }); f.initialize();
  assert.equal(f.state.requests.length, 0);
  assert.deepEqual(f.state.intervals.map(timer => timer.delay), [1000]);
  assert.equal(f.nodes.refresh.listeners.click.length, 1);
  await f.click('refresh'); assert.equal(f.state.requests.length, 0);
  assert.equal(f.state.startupAuthRequests.length, 1);
  assert.equal(f.state.startupAuthRequests[0].init.method, undefined);
  assert.equal(f.state.startupRequests.length, 0);
  const absent = fixture({ absent: true });
  assert.equal(absent.state.requests.length, 0); assert.equal(absent.state.intervals.length, 0);
});

test('Router cards: expected absence is aligned; missing expected accounts and open jobs retain their actions', async () => {
  const f = takeoverFixture(true); await f.ready;
  const row = f.state.data.status.report.rows[0];
  row.reference.expectedPresence = 'absent';
  row.issues = [];
  f.state.data.status.state = 'aligned';
  await f.click('status-load');
  assert.match(f.nodes.issues.textContent, /Keine Abweichung\.|Keine Bereinigung erforderlich\./);
  assert.doesNotMatch(f.nodes.issues.textContent, /Datenbank erwartet ein Konto|wiederherstellen/);
  assert.equal(f.nodes.issues.querySelectorAll('[data-takeover-row]').length, 1);
  assert.equal(f.nodes.issues.querySelectorAll('[data-cleanup-row-preview]').length, 1);
  assert.equal(f.nodes.summary.textContent, '');
  row.reference.expectedPresence = 'present';
  row.issues = ['router_user_missing'];
  f.state.data.status.state = 'differences';
  await f.click('status-load');
  assert.match(f.nodes.issues.textContent, /Datenbank erwartet ein Konto, das auf dem Router fehlt/);
  assert.equal(f.nodes.issues.querySelectorAll('[data-takeover-row]').length, 1);
  row.reference.expectedPresence = 'absent'; row.issues = [];
  f.state.data.status.observations = [{ reference: row.reference, source: 'revocation', operationStatus: 'pending', inProgress: true, requiresReview: false }];
  await f.click('status-load');
  assert.match(f.nodes.issues.textContent, /Router bereits bereinigt; ein Datenbankvorgang ist weiterhin offen/);
  assert.equal(f.nodes.issues.querySelectorAll('[data-takeover-row]').length, 1);
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 0);
});

test('Router UI: opening loads only cached status and renders names and warnings as literal text', async () => {
  const f = fixture(), marker = '<img src=x onerror=alert(1)>';
  f.state.data.warning = '<svg onload=alert(2)>';
  f.state.data.status.report.rows[0].reference.username = marker;
  await f.open();
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.requests[0].url, endpoint);
  assert.equal(f.state.requests[0].init.method, undefined);
  assert.equal(f.state.requests[0].init.cache, 'no-store');
  assert.deepEqual(f.state.deadlines, [10000, 10000]);
  assert.equal(f.nodes.warning.textContent, f.state.data.warning);
  assert.equal(f.nodes.warning.hidden, false);
  assert.ok(f.nodes.issues.textContent.includes(marker));
  assert.match(f.nodes.issues.textContent, /Datenbank erwartet ein Konto, das auf dem Router fehlt/);
  assert.match(f.nodes.issues.textContent, /keine Datenbankzuordnung/i);
  assert.equal(f.nodes['auth-login'].hidden, true);
  assert.equal(f.nodes['router-workspace'].hidden, false);
  assert.equal(f.nodes.summary.textContent, ''); assert.equal(f.nodes.refresh.disabled, false);
});

test('Router cards: comparison details preserve open and closed state without raw router IDs', async () => {
  const f = takeoverFixture(true); await f.ready;
  const walk = node => node.children.flatMap(child => [child, ...walk(child)]);
  const details = () => walk(f.nodes.issues).filter(node => typeof node.dataset.routerDetailKey === 'string' && !node.dataset.routerDetailKey.endsWith(':overview'));
  let nodes = details();
  assert.equal(nodes.length, 2);
  for (const node of nodes) node.open = true;
  await f.click('status-load');
  nodes = details();
  assert.equal(nodes.length, 2);
  assert.ok(nodes.every(node => node.open));
  for (const node of nodes) node.open = false;
  await f.tick();
  assert.ok(details().every(node => !node.open));
  assert.equal(f.nodes.issues.textContent.includes('*3'), false);
});
test('Router cards: technical details preserve explicit open and closed state across polling without leaking to another device', async () => {
  const f = takeoverFixture(true); await f.ready;
  const walk = node => node.children.flatMap(child => [child, ...walk(child)]);
  const details = () => walk(f.nodes.issues).filter(node => typeof node.dataset.routerDetailKey === 'string' && !node.dataset.routerDetailKey.endsWith(':comparison') && !node.dataset.routerDetailKey.endsWith(':overview'));
  const lookup = f.nodes.issues.querySelectorAll.bind(f.nodes.issues);
  f.nodes.issues.querySelectorAll = selector => selector === 'details[data-router-detail-key][open]' ? details().filter(node => node.open) : lookup(selector);
  assert.equal(details().length, 1);
  details()[0].open = true;
  for (let index = 0; index < 3; index++) {
    await f.tick();
    assert.equal(details().length, 1);
    assert.equal(details()[0].open, true);
  }
  details()[0].open = false;
  await f.tick();
  assert.equal(details()[0].open, false);
  details()[0].open = true;
  const row = f.state.data.status.report.rows[0];
  row.reference = { ...row.reference, deviceId: 26, username: 'guest-3-26-deadbeef' };
  await f.click('status-load');
  assert.equal(details()[0].open, false);
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 0);
});

test('Router UI: unknown, stale and disabled states remove previously displayed reports', async () => {
  for (const kind of ['unknown', 'stale', 'disabled']) {
    const f = fixture(); await f.click('status-load');
    assert.equal(f.nodes.issues.children.filter(node => node.attributes.role === 'listitem').length, 2);
    assert.ok(f.nodes.issues.querySelector('[data-router-selection-actions]'));
    if (kind === 'disabled') f.state.data = { enabled: false, warning: null, status: null };
    else { f.state.data.status.state = kind; f.state.data.status.reason = kind === 'stale' ? 'stale_result' : 'router_unavailable'; }
    await f.click('status-load');
    assert.equal(f.nodes.issues.children.length, 0);
    assert.equal(f.nodes.summary.textContent, '');
    assert.equal(f.nodes.status.textContent.includes('Abgleich ohne Abweichungen'), false);
    assert.equal(f.nodes.refresh.disabled, kind === 'disabled');
  }
});

test('Router UI: transport, HTTP, JSON and malformed status failures hide old results and allow manual status recovery', async () => {
  const marker = 'PRIVATE_UI_FAILURE';
  for (const handler of [async () => { throw new Error(marker); }, async () => ({ ok: false }),
    async () => ({ ok: true, async json() { throw new Error(marker); } }), async () => response({ enabled: true, status: { state: '__proto__' } })]) {
    const f = fixture(); await f.click('status-load');
    f.state.handler = handler; await f.click('status-load');
    assert.equal(f.nodes['auth-controls'].hidden, true);
    assert.equal(f.nodes['router-workspace'].hidden, true);
    assert.equal(f.nodes['auth-expiry'].textContent, '');
    assert.equal(f.nodes['auth-login'].hidden, false);
    assert.match(f.nodes['auth-status'].textContent, /Wartungsstatus nicht verfügbar/);
    assert.equal(f.nodes.status.textContent.includes(marker), false);
    assert.equal(f.nodes.issues.children.length, 0);
    assert.equal(f.nodes.times.textContent, ''); assert.equal(f.nodes.summary.textContent, '');
    assert.equal(f.nodes.refresh.disabled, true); assert.equal(f.nodes['status-load'].disabled, false);
    f.state.handler = null; await f.click('status-load');
    assert.equal(f.nodes.refresh.disabled, false);
    assert.equal(f.nodes.issues.children.filter(node => node.attributes.role === 'listitem').length, 2);
  }
});

test('Router UI: explicit read-only refresh needs no second dialog and blocks duplicate actions while pending', async () => {
  const f = fixture(); await f.click('status-load');
  let finish;
  f.state.confirm = false;
  f.state.handler = () => new Promise(resolve => { finish = resolve; });
  await f.click('refresh');
  assert.equal(f.state.requests.length, 2);
  const request = f.state.requests[1];
  assert.equal(f.state.confirmations.length, 0);
  assert.equal(request.url, endpoint + '/refresh'); assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers['X-Guest-Admin-Action'], 'refresh-router-state');
  assert.equal(request.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.init.body), { confirmed: true });
  assert.equal(request.init.cache, 'no-store'); assert.equal(request.init.signal.fixtureTimeout, 120000);
  assert.equal(f.nodes.refresh.disabled, true); assert.equal(f.nodes['status-load'].disabled, true);
  assert.equal(f.panel.attributes['aria-busy'], 'true'); assert.equal(f.nodes.issues.children.length, 0);
  await f.click('refresh'); await f.click('status-load'); await f.tick();
  assert.equal(f.state.requests.length, 2);
  finish(response(payload({ state: 'aligned', report: { rows: [], orphans: [] } })));
  await flush();
  assert.match(f.nodes.status.textContent, /Abgleich ohne Abweichungen/);
  assert.equal(f.nodes['router-workspace'].hidden, false);
  assert.equal(f.nodes['auth-controls'].hidden, false);
  assert.equal(f.nodes['auth-login'].hidden, true);
  assert.equal(f.nodes['auth-expiry'].textContent.startsWith('Freigeschaltet bis'), true);
  assert.equal(f.panel.attributes['aria-busy'], 'false'); assert.equal(f.nodes.refresh.disabled, false);
});

test('Router UI: a failed refresh never retries POST automatically and status can be read again', async () => {
  const f = fixture(); await f.open();
  f.state.handler = async (_url, init) => {
    if (init.method === 'POST') throw new Error('PRIVATE_POST_FAILURE');
    return response(payload({ state: 'unknown', reason: 'router_unavailable', report: null }));
  };
  await f.click('refresh');
  assert.match(f.nodes.status.textContent, /Abgleich nicht bestätigt/);
  assert.equal(f.nodes.status.textContent.includes('PRIVATE_POST_FAILURE'), false);
  assert.equal(f.nodes.refresh.disabled, false); assert.equal(f.panel.attributes['aria-busy'], 'false');
  await f.tick(); await f.tick();
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 1);
  await f.click('status-load');
  assert.match(f.nodes.status.textContent, /Routerzustand nicht bestätigt/);
  assert.equal(f.nodes.refresh.disabled, false);
});

test('Router UI: pending status reads serialize refresh and cannot overwrite its result', async () => {
  for (const rejectOld of [false, true]) {
    const f = fixture(); await f.click('status-load');
    let resolveOld, failOld;
    f.state.handler = () => new Promise((resolve, reject) => { resolveOld = resolve; failOld = reject; });
    await f.click('status-load'); await f.click('refresh');
    assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 0);
    if (rejectOld) failOld(new Error('PRIVATE_LATE_FAILURE')); else resolveOld(response(payload()));
    await flush();
    assert.equal(f.nodes['router-workspace'].hidden, rejectOld);
    assert.equal(f.nodes['auth-controls'].hidden, rejectOld);
    assert.equal(f.nodes['auth-login'].hidden, !rejectOld);
    assert.equal(f.nodes['auth-expiry'].textContent.startsWith('Freigeschaltet bis'), !rejectOld);
    f.state.handler = null; await f.click('status-load');
    f.state.handler = async (_url, init) => response(init.method === 'POST'
      ? payload({ state: 'aligned', report: { rows: [], orphans: [] } }) : payload());
    await f.click('refresh');
    const latest = f.nodes.status.textContent;
    assert.match(latest, /Abgleich ohne Abweichungen/);
    await flush(); assert.equal(f.nodes.status.textContent, latest);
    assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 1);
    assert.equal(f.nodes.issues.children.filter(node => node.attributes.role === 'listitem').length, 0);
    assert.equal(f.nodes.refresh.disabled, false); assert.equal(f.nodes['status-load'].disabled, false);
    assert.equal(f.nodes.status.textContent.includes('PRIVATE_'), false);
  }
});

test('Router UI: idle timers never fetch status or rebuild cards; status loading is explicit', async () => {
  const f = fixture(); await f.ready;
  f.panel.open = true;
  const cards = [...f.nodes.issues.children];
  await f.tick(); await f.tick();
  assert.equal(f.state.requests.length, 0);
  assert.deepEqual(f.nodes.issues.children, cards);
  await f.click('status-load');
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.requests[0].url, endpoint);
});

test('Router UI: large reports retain total counts but render at most 200 issue rows without mutating input', async () => {
  const f = takeoverFixture(true);
  f.state.data.status.report.rows = Array.from({ length: 205 }, (_, index) => ({
    reference: { username: 'guest-2-' + (index + 1) + '-abcdef12', registrationId: 2, deviceId: index + 1 },
    users: [], sessions: [], cookies: [], issues: ['router_user_missing'] }));
  f.state.data.status.report.orphans = payload().status.report.orphans;
  const before = JSON.stringify(f.state.data);
  await f.click('status-load');
  assert.equal(f.nodes.issues.querySelectorAll('article').length, 200);
  assert.equal(f.nodes.issues.querySelectorAll('[data-router-selection]').length, 1);
  assert.doesNotMatch(f.nodes.summary.textContent, /DB-Zuordnungen|Nur auf Router/);
  assert.match(f.nodes.issues.textContent, /205 Gerät\(e\) im Bericht/);
  assert.match(f.nodes.summary.textContent, /ersten 200/);
  assert.equal(JSON.stringify(f.state.data), before);
});

test('Router UI: progress and review remain explicit and a running check is not presented as a final result', async () => {
  const f = fixture();
  for (const [state, expected] of [['in_progress', /Gastvorgänge laufen/], ['needs_review', /Technische Prüfung erforderlich/]]) {
    f.state.data.status.state = state; f.state.data.status.checking = true;
    await f.click('status-load');
    assert.match(f.nodes.status.textContent, expected); assert.match(f.nodes.status.textContent, /Wird gelesen/);
    assert.equal(f.nodes.status.textContent.includes('Abgleich ohne Abweichungen'), false);
  }
  f.state.data.status.checkedAt = null; f.state.data.status.lastSuccessfulAt = null;
  await f.click('status-load'); assert.equal(f.nodes.times.textContent.includes('Invalid Date'), false);
});

test('Superadmin UI: locked and unconfigured states cannot read reports or start a comparison', async () => {
  for (const options of [{ elevated: false }, { enabled: false }]) {
    const f = fixture(options); await f.ready;
    assert.equal(f.nodes.refresh.disabled, true);
    assert.equal(f.nodes['auth-lock'].hidden, true);
    assert.equal(f.nodes['auth-form'].hidden, options.enabled === false);
    await f.click('refresh'); await f.open();
    assert.equal(f.state.requests.length, 0);
    assert.equal(f.nodes.issues.children.length, 0);
    assert.ok(f.state.authRequests.every(request => request.init.method === undefined));
  }
});

test('Superadmin UI: unlock posts the password once, clears the field and loads reports only after confirmation', async () => {
  const f = fixture({ elevated: false }); await f.ready;
  await f.submit('UI_TEST_ONLY_PASSWORD');
  const posts = f.state.authRequests.filter(request => request.init.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/maintenance/godmode/unlock');
  assert.equal(posts[0].init.headers['X-Guest-Admin-Action'], 'godmode-unlock');
  assert.deepEqual(JSON.parse(posts[0].init.body), { password: 'UI_TEST_ONLY_PASSWORD' });
  assert.equal(f.nodes['auth-password'].value, '');
  assert.equal(f.nodes['auth-form'].hidden, true);
  assert.equal(f.nodes['auth-lock'].hidden, false);
  assert.equal(f.nodes.refresh.disabled, false);
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.nodes['auth-status'].textContent.includes('UI_TEST_ONLY_PASSWORD'), false);
});

test('Superadmin UI: rejected and malformed unlock results never reveal reports or automatically repeat passwords', async () => {
  for (const result of [{ ok: false, status: 403 }, response({ status: 'unlocked', expiresAt: 'invalid' })]) {
    const f = fixture({ elevated: false }); await f.ready;
    f.state.authHandler = async () => result;
    await f.submit('UI_PRIVATE_PASSWORD');
    assert.equal(f.nodes['auth-password'].value, '');
    assert.equal(f.nodes.refresh.disabled, true);
    assert.equal(f.nodes.issues.children.length, 0);
    assert.equal(f.state.requests.length, 0);
    assert.match(f.nodes['auth-status'].textContent, /Freischaltung nicht bestätigt/);
    assert.equal(f.nodes['auth-status'].textContent.includes('UI_PRIVATE_PASSWORD'), false);
    assert.equal(f.state.authRequests.filter(request => request.init.method === 'POST').length, 1);
  }
});

test('Superadmin UI: expiry clears the report and blocks refresh without a new grant', async () => {
  const f = fixture(); await f.ready;
  assert.equal(f.nodes.issues.children.filter(node => node.attributes.role === 'listitem').length, 2);
  assert.ok(f.nodes.issues.querySelector('[data-router-selection-actions]'));
  f.state.time = f.state.expiresAt;
  await f.tick(); await f.click('refresh');
  assert.equal(f.nodes.issues.children.length, 0);
  assert.equal(f.nodes.refresh.disabled, true);
  assert.equal(f.nodes['auth-form'].hidden, false);
  assert.equal(f.state.requests.length, 0);
  assert.equal(f.state.authRequests.filter(request => request.init.method === 'POST').length, 0);
});

test('Superadmin UI: locking clears the report immediately and sends the exact lock confirmation', async () => {
  const f = fixture(); await f.ready;
  await f.click('auth-lock');
  const request = f.state.authRequests.find(request => request.init.method === 'POST');
  assert.equal(request.url, '/api/maintenance/godmode/lock');
  assert.equal(request.init.headers['X-Guest-Admin-Action'], 'godmode-lock');
  assert.deepEqual(JSON.parse(request.init.body), { confirmed: true });
  assert.equal(f.nodes.issues.children.length, 0);
  assert.equal(f.nodes.refresh.disabled, true);
  assert.match(f.nodes['auth-status'].textContent, /wieder gesperrt/);
});

test('Superadmin UI: unconfirmed lock stays locally closed and does not claim server revocation', async () => {
  const f = fixture(); await f.ready;
  f.state.authHandler = async () => { throw new Error('PRIVATE_LOCK_ERROR'); };
  await f.click('auth-lock');
  assert.equal(f.nodes.issues.children.length, 0);
  assert.equal(f.nodes.refresh.disabled, true);
  assert.match(f.nodes['auth-status'].textContent, /serverseitige Sperrung nicht bestätigt/);
  assert.equal(f.nodes['auth-status'].textContent.includes('PRIVATE_LOCK_ERROR'), false);
});

test('Router dashboard: maintenance has its own main tab outside history and loads one external script', { timeout: 15000 }, async () => {
  const { readFileSync } = await import('node:fs');
  const { default: Fastify } = await import('fastify');
  const { default: helmet } = await import('@fastify/helmet');
  const { escapeHtml, page, sendBrowserScript } = await import('../dist/admin-prod-src-html.js');
  const built = readServerSource('js');
  function position(marker) {
    const index = built.indexOf(marker);
    assert.ok(index >= 0, marker);
    assert.equal(built.indexOf(marker, index + marker.length), -1, marker);
    return index;
  }
  function between(first, last) {
    const a = position(first), b = position(last);
    assert.ok(b > a); return built.slice(a, b);
  }
  const history = new Function(between('function historyPanelHtml(', 'function dashboardHtml(') + ';return historyPanelHtml;')();
  const guest = new Function(between('function accessTypeTitle(', 'function historyPanelHtml(') + ';return guestPanelHtml;')();
  const configuration = { qr: { autoRefreshSeconds: 5 } };
  const credentials = { enabled: true };
  const dashboard = new Function('config', 'process', 'escapeHtml', 'guestPanelHtml', 'historyPanelHtml',
    between('function dashboardHtml(', '\n// views-end') + ';return [dashboardHtml, dashboardBrowserScript];')(
      configuration, { env: {} }, escapeHtml, guest, history);
  const app = Fastify({ logger: false });
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('app', 'fastifyHelmet',
      between('await app.register(fastifyHelmet, {', 'await app.register(fastifyRateLimit, {'))(app, helmet);
    new Function('app', 'getRequestActor', 'page', 'dashboardHtml', 'dashboardBrowserScript', 'routerReconciliationMarkup',
      'routerReconciliationBrowserScript', 'config', 'escapeHtml', 'godmodeCredentials', 'sendBrowserScript', 'accessResumeBrowserScript', 'budgetResetBrowserScript',
      between('app.get("/",', 'registerGuestRoutes(app);'))(
        app, () => ({ subject: 'dashboard-fixture', username: 'Dashboard Fixture', email: null, source: 'trusted-proxy' }), page,
        dashboard[0], dashboard[1], routerReconciliationMarkup, routerReconciliationBrowserScript, configuration, escapeHtml, credentials,
        sendBrowserScript, () => '', () => '');
    const etags = [];
    for (let index = 0; index < 4; index++) {
      credentials.enabled = index < 2;
      const reply = await app.inject({ method: 'GET', url: '/' });
      assert.equal(reply.statusCode, 200, reply.body);
      assert.equal((reply.body.match(/<script\b/g) ?? []).length, 1);
      assert.equal((reply.body.match(/<script src="\/admin\.js"><\/script>/g) ?? []).length, 1);
      const script = await app.inject({ method: 'GET', url: '/admin.js' });
      assert.equal(script.statusCode, 200);
      assert.match(String(script.headers['content-type']), /^application\/javascript/);
      assert.equal(script.headers['cache-control'], 'private, no-cache');
      assert.equal(script.headers['x-content-type-options'], 'nosniff');
      const etag = String(script.headers.etag);
      assert.match(etag, /^"[A-Za-z0-9_-]{32}"$/);
      const again = await app.inject({ method: 'GET', url: '/admin.js', headers: { 'if-none-match': etag } });
      assert.equal(again.statusCode, 304);
      assert.equal(again.body, '');
      etags.push(etag);
      const scripts = [[null, null, script.body]];
      assert.equal(scripts[0][2].includes(code), credentials.enabled);
      assert.doesNotThrow(() => new Script(scripts[0][2]));
      const csp = String(reply.headers['content-security-policy']);
      assert.match(csp, /(?:^|;)\s*script-src 'self'(?:;|$)/);
      assert.doesNotMatch(csp, /nonce-/);
      assert.doesNotMatch(reply.body, /<style\b/i);
      assert.equal((reply.body.match(/<link rel="stylesheet" href="\/admin\.css">/g) ?? []).length, 1);
      assert.match(csp, /(?:^|;)\s*style-src\s[^;]*'self'/);
      const bodyStart = reply.body.indexOf('<body>');
      assert.ok(bodyStart >= 0);
      const html = reply.body.slice(bodyStart, reply.body.indexOf('<script'));
      if (!credentials.enabled) {
        assert.doesNotMatch(html, /id="tab-router"|id="panel-router"|data-router-reconciliation|data-router-panel/);
        assert.equal((html.match(/data-tab="(?:day|holiday|history)"/g) ?? []).length, 3);
        assert.doesNotMatch(scripts[0][2], /\/api\/maintenance\//);
        assert.match(scripts[0][2], /const availableTabs = \["day","holiday","history"\]/);
        assert.match(scripts[0][2], /if \(tab === "router" && !availableTabs\.includes\("router"\)\) tab = "day"/);
        continue;
      }
      const list = html.indexOf('data-history-list-view'), panel = html.indexOf('data-router-reconciliation');
      const filters = html.indexOf('class="history-controls"'), detail = html.indexOf('data-history-detail-view');
      const router = html.indexOf('id="panel-router"');
      assert.ok(list >= 0 && filters > list && detail > filters && router > detail && panel > router);
      assert.doesNotMatch(history(), /data-router-reconciliation/);
      assert.match(html, /id="tab-router"[\s\S]*?aria-controls="panel-router"[\s\S]*?data-tab="router"/);
      assert.equal((html.match(/data-router-panel(?=[\s>])/g) ?? []).length, 1);
      assert.equal((html.match(/data-router-reconciliation(?=[\s>])/g) ?? []).length, 1);
      assert.ok(html.includes(markup)); assert.match(html, /data-router-refresh disabled/);
    }
    assert.equal(etags[0], etags[1]);
    assert.notEqual(etags[1], etags[2]);
  } finally { await app.close(); }
});


const maintenanceEndpoint = '/api/maintenance/router-maintenance';
const maintenanceActions = ['adopt_router', 'restore_router', 'delete_database'];
function maintenanceFixture(options = {}) {
  return fixture({ ...options, setup({ nodes, panel, state, document, window }) {
    const area = new Element(), lookup = panel.querySelector, listeners = {};
    for (const key of ['message','status','dialog','title','text','scope','devices','effects','yes','no']) nodes['maintenance-' + key] = new Element();
    area.querySelector = selector => nodes[selector.slice(6, -1)] ?? null;
    panel.querySelector = selector => selector === '[data-router-maintenance]' ? options.batch ? null : area : lookup(selector);
    panel.closest = selector => selector === '[data-router-panel]' ? { classList: { contains: name => name === 'active' && state.active } } : null;
    document.addEventListener = (name, callback) => { (listeners[name] ??= []).push(callback); };
    state.tabChange = tab => { state.active = tab === 'router'; for (const callback of listeners['guest-admin-tabchange'] ?? []) callback({ detail: { tab } }); };
    state.hide = () => { document.hidden = true; for (const callback of listeners.visibilitychange ?? []) callback({}); };
    state.capabilities = { executionEnabled: true, actions: [...maintenanceActions] };
    state.maintenanceJob = null;
    if (options.batch) {
      const batchArea = new Element(), sharedLookup = panel.querySelector;
      state.batchArea = batchArea;
      for (const key of ['message','status','dialog','title','text','details','selection','reasons','results','yes','no']) {
        const node = new Element(key === 'dialog' ? 'dialog' : ['status','yes','no'].includes(key) ? 'button' : 'div');
        node.setAttribute('data-router-batch-' + key, ''); batchArea.append(node); nodes['router-batch-' + key] = node;
      }
      const toolbar = new Element(); batchArea.append(toolbar);
      for (const [action,label] of [['adopt_router','Router → DB'],['restore_router','DB → Router'],['delete_database','Nur DB löschen'],['delete_router','Nur Router löschen'],['delete_guest','DB & Router löschen']]) {
        const button = new Element('button'); button.setAttribute('data-router-batch-action',action); button.textContent = label; button.disabled = true; toolbar.append(button);
      }
      for (const key of ['dialog','title','text','message','yes','no']) nodes['maintenance-' + key] = nodes['router-batch-' + key];
      nodes['maintenance-devices'] = nodes['router-batch-details']; nodes['maintenance-effects'] = nodes['router-batch-details'];
      panel.querySelector = selector => selector === '[data-router-batch]' ? batchArea : sharedLookup(selector);
      state.data.status.report = { rows: [2,3].map((registrationId,index) => ({ reference: { registrationId, deviceId: 24 + index, username: 'guest-' + registrationId + '-' + (24 + index) + '-abcdef12' }, users: [], sessions: [], cookies: [], issues: ['router_user_missing'] })), orphans: [] };
      state.maintenanceBatch = null;
    }
    state.data.status.checkedAt = state.time;
    state.timeouts = [];
    window.setTimeout = (callback, delay) => { state.timeouts.push({ callback, delay }); return state.timeouts.length; };
    state.handler = async (url, init) => {
      if (options.batch && url === '/api/maintenance/batch-capabilities') return response({ actions: ['delete_router', 'delete_guest'] });
      if (options.batch && url === '/api/maintenance/batch-overview') return response({ entries: [], truncated: false });
      if (options.batch && url === '/api/maintenance/router-import') return response({ executionEnabled: false, actions: [], job: null });
      if (options.batch && url.startsWith(maintenanceEndpoint + '/batch')) {
        if (url.endsWith('/preview')) {
          const body = JSON.parse(init.body); assert.equal(init.headers['X-Guest-Admin-Action'],'preview-router-maintenance-batch');
          state.maintenanceBatch = { id: '60', ...body, digest: 'cd'.repeat(32), confirmationText: 'SAMMELAKTION ' + body.action + ' BESTAETIGEN', confirmed: false, canConfirm: true,
            jobs: body.registrationIds.map((registrationId,index) => ({ id: String(51 + index), requestId: body.requestId, registrationId, action: body.action, digest: 'ab'.repeat(32), confirmationText: 'REGISTRIERUNG ' + registrationId + ' BESTAETIGEN', status: 'awaiting_confirmation', confirmed: false, canConfirm: true, createdAt: state.time, expiresAt: state.time + 60000, deviceIds: [24 + index], effects: body.action === 'delete_database' ? [] : [{ deviceId: 24 + index, username: 'guest-' + registrationId + '-' + (24 + index) + '-abcdef12', effect: body.action === 'adopt_router' ? 'update_database_reference' : 'create_router_account' }] })) };
          state.changeBatch?.(state.maintenanceBatch);
        }
        if (url.endsWith('/confirm')) {
          assert.equal(init.headers['X-Guest-Admin-Action'],'confirm-router-maintenance-batch');
          assert.deepEqual(JSON.parse(init.body),{ id: '60', digest: state.maintenanceBatch.digest, confirmationText: state.maintenanceBatch.confirmationText, confirmed: true });
          state.maintenanceBatch.confirmed = true; state.maintenanceBatch.canConfirm = false;
          for (const job of state.maintenanceBatch.jobs) { job.confirmed = true; job.canConfirm = false; job.status = 'execution_pending'; }
          if (state.loseConfirmationResponse) throw new Error('PRIVATE_BATCH_RESPONSE_LOST');
        }
        if (url.endsWith('/cancel')) {
          assert.equal(init.headers['X-Guest-Admin-Action'],'cancel-router-maintenance-batch'); assert.deepEqual(JSON.parse(init.body),{ id: '60', confirmed: true });
          state.maintenanceBatch.canConfirm = false; for (const job of state.maintenanceBatch.jobs) { job.status = 'cancelled'; job.canConfirm = false; }
        }
        return response({ ...state.capabilities, batch: state.maintenanceBatch });
      }
      if (!url.startsWith(maintenanceEndpoint)) {
        if (url === endpoint + '/refresh') { state.time += 10; state.data.status.checkedAt = state.time; state.changeComparison?.(state.data.status); }
        return response(state.data);
      }
      if (url.endsWith('/preview')) {
        const body = JSON.parse(init.body);
        state.maintenanceJob = { id: '51', requestId: body.requestId, registrationId: body.registrationId, action: body.action,
          status: 'awaiting_confirmation', confirmed: false, canConfirm: true,
          createdAt: state.time, expiresAt: state.time + 60000, digest: 'ab'.repeat(32),
          confirmationText: 'EXAKTE BESTAETIGUNG REGISTRIERUNG 2', deviceIds: [24,26],
          effects: body.action === 'delete_database' ? [] : [{ deviceId: 24, username: 'guest-2-24-abcdef12',
            effect: body.action === 'adopt_router' ? 'update_database_reference' : 'create_router_account' }] };
        state.changePlan?.(state.maintenanceJob);
        if (state.holdPreview) await state.holdPreview;
      }
      if (url.endsWith('/confirm')) {
        state.maintenanceJob = { ...state.maintenanceJob, confirmed: true, canConfirm: false, status: 'execution_pending' };
        if (state.loseConfirmationResponse) throw new Error('PRIVATE_MAINTENANCE_RESPONSE_LOST');
      }
      return response({ ...state.capabilities, job: state.maintenanceJob });
    };
  } });
}
const maintenanceRequests = (f, suffix) => f.state.requests.filter(request => request.url === maintenanceEndpoint + suffix);
async function chooseBatch(f, action = 'restore_router') {
  await f.ready;
  for (const checkbox of f.nodes.issues.querySelectorAll('[data-router-selection]')) { checkbox.checked = true; checkbox.emit('change'); }
  const button = f.state.batchArea.querySelectorAll('[data-router-batch-action]').find(value => value.dataset.routerBatchAction === action);
  assert.ok(button); assert.equal(button.disabled,false); button.emit('click'); await flush();
}
for (const action of maintenanceActions) for (const choice of ['yes','no','escape','expired','locked','lost-response']) test('Batch UI: shared dialog and single-shot decision / ' + action + '/' + choice, async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready;
  if (action === 'adopt_router') { for (const row of f.state.data.status.report.rows) row.users = [{ id: '*' + row.reference.deviceId, username: row.reference.username }]; await f.click('status-load'); }
  await chooseBatch(f,action);
  assert.equal(f.nodes['maintenance-dialog'].open,true,f.nodes['router-batch-message'].textContent);
  assert.match(f.nodes['router-batch-details'].textContent,/GESAMTE Registrierung #2/); assert.match(f.nodes['router-batch-details'].textContent,/GESAMTE Registrierung #3/);
  assert.match(f.nodes['maintenance-devices'].textContent,/Registrierung #2/); assert.match(f.nodes['maintenance-devices'].textContent,/Registrierung #3/);
  const body = JSON.parse(maintenanceRequests(f,'/batch/preview')[0].init.body); assert.deepEqual(body.registrationIds,[2,3]); assert.equal(body.action,action);
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
  if (choice === 'escape') f.nodes['maintenance-dialog'].emit('cancel');
  else if (choice === 'locked') await f.click('auth-lock');
  else if (choice === 'expired') { f.state.time = f.state.maintenanceBatch.jobs[0].expiresAt; await f.tick(); assert.equal(f.nodes['maintenance-yes'].disabled,true); await f.click('maintenance-yes'); await f.click('maintenance-no'); }
  else { f.state.loseConfirmationResponse = choice === 'lost-response'; await f.click(choice === 'no' ? 'maintenance-no' : 'maintenance-yes'); }
  const accepted = ['yes','lost-response'].includes(choice);
  assert.equal(f.nodes['maintenance-dialog'].open,accepted); assert.equal(maintenanceRequests(f,'/batch/confirm').length,accepted ? 1 : 0);
  if (accepted) { assert.equal(f.nodes['maintenance-yes'].hidden,true); assert.equal(f.nodes['maintenance-yes'].disabled,true); }
  assert.equal(maintenanceRequests(f,'/confirm').length,0); assert.equal(maintenanceRequests(f,'/preview').length,0);
  await f.click('maintenance-yes'); await f.tick();
  if (choice === 'lost-response') { await f.click('maintenance-no'); await chooseBatch(f,action); assert.equal(f.nodes['maintenance-dialog'].open,true); assert.ok(f.state.requests.some(request => request.url === maintenanceEndpoint + '/batch?id=60' && request.init.method === 'GET')); }
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,accepted ? 1 : 0); assert.equal(maintenanceRequests(f,'/batch/preview').length,1);
  assert.doesNotMatch(f.nodes['router-batch-message'].textContent,/PRIVATE_/);
});
for (const kind of ['request','scope','duplicate-child','foreign-effect','confirmed','expired']) test('Batch UI: unsafe or expired aggregate cannot enable confirmation / ' + kind, async () => {
  const f = maintenanceFixture({ batch: true }); f.state.changeBatch = value => {
    if (kind === 'request') value.requestId = '22222222-2222-4222-8222-222222222222';
    if (kind === 'scope') value.registrationIds = [2,4];
    if (kind === 'duplicate-child') value.jobs[1].id = value.jobs[0].id;
    if (kind === 'foreign-effect') value.jobs[1].effects[0].username = 'guest-4-25-abcdef12';
    if (kind === 'confirmed') { value.confirmed = true; value.canConfirm = false; for (const job of value.jobs) { job.confirmed = true; job.canConfirm = false; job.status = 'execution_pending'; } }
    if (kind === 'expired') { value.jobs[1].createdAt -= 60000; value.jobs[1].expiresAt = f.state.time; }
  };
  await chooseBatch(f); assert.equal(f.nodes['maintenance-dialog'].open,false); await f.click('maintenance-yes'); assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
});
for (const kind of ['orphan','incomplete','protected']) test('Batch UI: unsuitable mixed selection remains disabled / ' + kind, async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready; const row = f.state.data.status.report.rows[1];
  if (kind === 'orphan') { row.username = row.reference.username; delete row.reference; }
  if (kind === 'incomplete') delete row.cookies;
  if (kind === 'protected') row.issues = ['protected_router_user'];
  await f.click('status-load'); for (const checkbox of f.nodes.issues.querySelectorAll('[data-router-selection]')) { checkbox.checked = true; checkbox.emit('change'); }
  const buttons = f.state.batchArea.querySelectorAll('[data-router-batch-action]'); assert.equal(buttons.length,5); assert.ok(buttons.every(button => button.disabled));
  for (const button of buttons) button.emit('click'); await flush(); assert.equal(maintenanceRequests(f,'/batch/preview').length,0);
});
test('Batch UI: partial outcome stays explicit and status polling never resends a confirmation', async () => {
  const f = maintenanceFixture({ batch: true }); await chooseBatch(f);
  assert.equal(f.nodes['maintenance-dialog'].open,true);
  assert.equal(maintenanceRequests(f,'/batch/preview').length,1);
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
  await f.click('maintenance-yes');
  f.state.maintenanceBatch.jobs[0].status = 'succeeded'; f.state.maintenanceBatch.jobs[1].status = 'needs_review'; f.state.time += 3000; await f.tick();
  assert.equal(f.nodes['maintenance-dialog'].open,true); assert.equal(f.nodes['router-batch-status'].hidden,true);
  assert.match(f.nodes['router-batch-details'].textContent,/Registrierung #3 · Prüfung erforderlich/);
  assert.match(f.nodes['router-batch-results'].textContent,/Registrierung #3 · Prüfung erforderlich/); assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,0);
  f.state.maintenanceBatch.jobs[1].status = 'succeeded'; await f.click('maintenance-no'); await chooseBatch(f); await f.tick();
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,1); assert.equal(maintenanceRequests(f,'/batch/preview').length,1); assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,1);
});
for (const age of [0,59999,60000]) test('Batch UI: fresh comparison reuse has an exact 60-second boundary / ' + age, async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready;
  f.state.time += age;
  await chooseBatch(f);
  assert.equal(f.nodes['maintenance-dialog'].open,true,f.nodes['router-batch-message'].textContent);
  assert.equal(maintenanceRequests(f,'/batch/preview').length,1);
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,age < 60000 ? 0 : 1);
  await f.click('maintenance-no'); await f.tick();
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
});
for (const count of [0,1,2]) test('Unified toolbar: exactly five visible actions, selection ' + count + ', no duplicate row controls', async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready;
  for (const row of f.state.data.status.report.rows) row.users = [{ id: '*' + row.reference.deviceId, username: row.reference.username }];
  await f.click('status-load');
  for (const checkbox of f.nodes.issues.querySelectorAll('[data-router-selection]').slice(0,count)) { checkbox.checked = true; checkbox.emit('change'); }
  const buttons = f.state.batchArea.querySelectorAll('[data-router-batch-action]');
  assert.equal(buttons.length,5); assert.equal((markup.match(/data-router-batch-action="/g) ?? []).length,5);
  assert.deepEqual(buttons.map(button => button.textContent),['Router → DB','DB → Router','Nur DB löschen','Nur Router löschen','DB & Router löschen']);
  assert.ok(buttons.every(button => !button.hidden && button.disabled === (count === 0)));
  for (const selector of ['[data-maintenance-action]','[data-cleanup-row-preview]','[data-takeover-row]','[data-router-batch-action]']) assert.equal(f.nodes.issues.querySelectorAll(selector).length,0,selector);
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length,0);
});
for (const internal of ['delete_router','delete_guest','import_router']) for (const count of [1,2]) for (const decision of (internal === 'delete_router' ? ['confirm','replace'] : ['confirm'])) test('Unified toolbar: native batch scope and single-shot confirmation / ' + internal + '/' + count + '/' + decision, async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready;
  const rows = f.state.data.status.report.rows.slice(0,count);
  for (const row of rows) { row.users = [{ id: '*' + row.reference.deviceId, username: row.reference.username }]; if (internal === 'import_router') { row.username = row.reference.username; delete row.reference; row.issues = ['database_reference_missing']; } }
  f.state.data.status.report = internal === 'import_router' ? { rows: [], orphans: rows } : { rows, orphans: [] };
  const base = internal === 'delete_router' ? '/api/maintenance/router-cleanup' : internal === 'delete_guest' ? takeoverEndpoint : '/api/maintenance/router-import';
  const header = internal === 'delete_router' ? 'router-cleanup-batch' : internal === 'delete_guest' ? 'guest-deletion-batch' : 'router-import-batch';
  const normal = f.state.handler; let stored = null;
  f.state.handler = async (url,init) => {
    if (url === '/api/maintenance/router-import') return response({ executionEnabled: internal === 'import_router', actions: internal === 'import_router' ? ['import_router'] : [], job: null });
    if (!url.startsWith(base + '/batch')) return normal(url,init);
    if (url.endsWith('/preview')) {
      const body = JSON.parse(init.body); assert.equal(init.headers['X-Guest-Admin-Action'],'preview-' + header);
      assert.equal(body.requestId,'11111111-1111-4111-8111-111111111111'); assert.equal(Object.hasOwn(body,'actor'),false);
      const names = rows.map(row => row.reference?.username ?? row.username);
      if (internal === 'delete_router') assert.deepEqual(body.targets,names.map(username => ({ kind: 'router',username })));
      else assert.deepEqual(body.registrationIds,names.map(name => Number(name.split('-')[1])));
      stored = { id: '70', requestId: body.requestId, action: internal, digest: 'cd'.repeat(32), confirmationText: 'EXAKTE GEMEINSAME BESTAETIGUNG', confirmed: false, canConfirm: true,
        ...(internal === 'delete_router' ? { targets: body.targets, expiresAt: f.state.time + 60000 } : { registrationIds: body.registrationIds }),
        jobs: names.map((name,index) => ({ id: internal === 'delete_router' ? 'aaaaaaaa-1111-4111-8111-' + String(index + 1).padStart(12,'0') : String(81 + index), username: internal === 'delete_router' ? name : undefined, registrationId: Number(name.split('-')[1]), status: 'awaiting_confirmation', confirmed: false, canConfirm: false, digest: 'ab'.repeat(32), createdAt: f.state.time, expiresAt: f.state.time + 60000, deviceIds: [Number(name.split('-')[2])], confirmationText: 'VOLLSTAENDIGE REGISTRIERUNG BESTAETIGEN', requiresTakeover: false,
          ...(internal === 'import_router' ? { targets: [{ username: name, routerId: rows[index].users[0].id }] } : internal === 'delete_guest' ? { preview: { users: rows[index].users, sessions: [], cookies: [] } } : {}) })) };
      if (internal === 'delete_router') stored.preview = stored.jobs.map((job,index) => ({ jobId: job.id, username: job.username, entries: { users: rows[index].users, sessions: [], cookies: [] } }));
    }
    if (url.endsWith('/cancel')) {
      assert.equal(internal,'delete_router');
      assert.equal(init.headers['X-Guest-Admin-Action'],'cancel-' + header);
      assert.deepEqual(JSON.parse(init.body),{ id: '70', confirmed: true });
      assert.equal(stored.confirmed,false);
      assert.ok(stored.jobs.every(job => job.status === 'awaiting_confirmation'));
      stored.canConfirm=false; stored.preview=null; stored.digest=null; stored.confirmationText=null; stored.expiresAt=null; for (const job of stored.jobs) job.status='cancelled';
      return response({ executionEnabled: true, actions: [internal], batch: stored });
    }
    if (url.endsWith('/confirm')) {
      assert.equal(init.headers['X-Guest-Admin-Action'],'confirm-' + header);
      assert.deepEqual(JSON.parse(init.body),{ id: '70', digest: stored.digest, confirmationText: stored.confirmationText, confirmed: true });
      stored.confirmed = true; stored.canConfirm = false; stored.preview = null;
      for (const job of stored.jobs) { job.confirmed = true; job.status = 'execution_pending'; job.preview = null; }
    }
    return response({ executionEnabled: true, actions: [internal], batch: stored });
  };
  await f.click('status-load'); await chooseBatch(f,internal === 'import_router' ? 'adopt_router' : internal);
  assert.equal(f.nodes['router-batch-dialog'].open,true,f.nodes['router-batch-message'].textContent);
  assert.equal(f.nodes['router-batch-yes'].disabled,false);
  assert.equal(f.state.requests.filter(request => request.url === base + '/batch/confirm').length,0);
  if (decision === 'replace') { f.nodes['router-batch-dialog'].emit('cancel'); await chooseBatch(f,'delete_router'); assert.equal(f.state.requests.filter(request => request.url === base + '/batch/cancel').length,1); assert.equal(f.nodes['router-batch-dialog'].open,true); assert.equal(f.state.requests.filter(request => request.url === base + '/batch/confirm').length,0); }
  await f.click('router-batch-yes'); await f.click('router-batch-yes'); await f.tick(); await f.click('router-batch-status');
  assert.equal(f.state.requests.filter(request => request.url === base + '/batch/preview').length,decision === 'replace' ? 2 : 1);
  assert.equal(f.state.requests.filter(request => request.url === base + '/batch/confirm').length,1);
  assert.equal(f.state.requests.filter(request => request.url === base + '/preview' || request.url === base + '/confirm').length,0);
  assert.equal(f.nodes['router-batch-results'].children.length,count);
});
for (const kind of ['aligned','unchanged','checking','differences','future','stale','partial','running']) test('Batch result retirement: verified comparison only / ' + kind, async () => {
  const f = maintenanceFixture({ batch: true }); await chooseBatch(f); await f.click('maintenance-yes');
  for (const job of f.state.maintenanceBatch.jobs) job.status = 'succeeded';
  if (kind === 'partial') f.state.maintenanceBatch.jobs[1].status = 'needs_review';
  if (kind === 'running') f.state.maintenanceBatch.jobs[1].status = 'executing';
  f.state.time += 3000; await f.tick();
  assert.equal(f.nodes['maintenance-dialog'].open,true);
  const before = JSON.stringify(f.state.maintenanceBatch);
  const postCount = () => f.state.requests.filter(request => request.init.method === 'POST').length;
  const writes = postCount(), baseline = f.state.data.status.checkedAt;
  f.state.time += 1000;
  f.state.data.status.checkedAt = f.state.time;
  f.state.data.status.state = kind === 'differences' ? 'differences' : 'aligned';
  f.state.data.status.checking = kind === 'checking';
  if (kind === 'unchanged') f.state.data.status.checkedAt = baseline;
  if (kind === 'future') f.state.data.status.checkedAt = f.state.time + 1;
  if (kind === 'stale') { f.state.time += 120000; f.state.data.status.checkedAt = f.state.time - 120000; }
  await f.click('status-load');
  assert.equal(f.nodes['router-batch-message'].hidden,true,kind);
  assert.equal(f.nodes['router-batch-results'].hidden,true,kind);
  assert.match(f.nodes['router-batch-details'].textContent,/Bestand noch nicht nachgeprüft/,kind);
  await f.click('maintenance-no');
  assert.equal(f.nodes['router-batch-message'].hidden,false,kind);
  assert.equal(f.nodes['router-batch-results'].hidden,false,kind);
  assert.equal(JSON.stringify(f.state.maintenanceBatch), before, 'Display retirement must not alter stored jobs');
  assert.equal(postCount(), writes, 'Status loading must not cancel, confirm or repeat writes');
  await f.click('router-batch-status');
  assert.equal(postCount(), writes, 'Repeated status reads must remain read-only');
});

for (const kind of ['same','change-action','duplicate','rejected','lost','malformed','selection','confirmed']) test('Batch preview replacement: bounded single-shot cancellation / ' + kind, async () => {
  const f = maintenanceFixture({ batch: true }); await f.ready;
  if (kind === 'change-action') { for (const row of f.state.data.status.report.rows) row.users = [{ id: '*' + row.reference.deviceId, username: row.reference.username }]; await f.click('status-load'); }
  await chooseBatch(f); f.nodes['maintenance-dialog'].emit('cancel');
  const normal = f.state.handler, cancelUrl = maintenanceEndpoint + '/batch/cancel';
  f.state.handler = async (url,init) => {
    if (url === cancelUrl && kind === 'rejected') return { ok: false, status: 409, async json() { return { error: 'Abbruch abgelehnt.' }; } };
    const result = await normal(url,init);
    if (url === cancelUrl && kind === 'lost') throw new Error('PRIVATE_CANCEL_RESPONSE_LOST');
    if (url === cancelUrl && kind === 'malformed') return response({ ...f.state.capabilities, batch: null });
    return result;
  };
  if (kind === 'selection') { const box = f.nodes.issues.querySelector('[data-router-selection]'); box.checked = false; box.emit('change'); }
  if (kind === 'confirmed') { f.state.maintenanceBatch.confirmed = true; f.state.maintenanceBatch.canConfirm = false; for (const job of f.state.maintenanceBatch.jobs) { job.confirmed = true; job.canConfirm = false; job.status = 'execution_pending'; } await f.click('router-batch-status'); }
  const action = kind === 'change-action' ? 'adopt_router' : 'restore_router';
  const button = f.state.batchArea.querySelectorAll('[data-router-batch-action]').find(value => value.dataset.routerBatchAction === action);
  const blocked = ['selection','confirmed'].includes(kind);
  assert.equal(button.disabled,false); // These cases reopen the original job; no replacement write is allowed.
  button.emit('click'); if (kind === 'duplicate') button.emit('click'); await flush(); await flush();
  const succeeds = ['same','change-action','duplicate'].includes(kind);
  assert.equal(maintenanceRequests(f,'/batch/cancel').length, blocked ? 0 : 1);
  assert.equal(maintenanceRequests(f,'/batch/preview').length, succeeds ? 2 : 1);
  if (blocked) { assert.equal(f.nodes['maintenance-dialog'].open,true); assert.equal(f.nodes['maintenance-yes'].disabled,kind==='selection'); assert.deepEqual(f.state.maintenanceBatch.registrationIds,[2,3]); if(kind==='confirmed') assert.match(f.nodes['maintenance-yes'].textContent,/Wartungssperren prüfen/); }
  assert.equal(maintenanceRequests(f,'/batch/confirm').length, 0);
  if (succeeds) { assert.equal(f.nodes['maintenance-dialog'].open,true); assert.equal(f.state.maintenanceBatch.action,action); assert.equal(f.state.maintenanceBatch.confirmed,false); const writes=f.state.requests.filter(value=>value.init.method==='POST').map(value=>value.url); assert.ok(writes.indexOf(cancelUrl)<writes.lastIndexOf(maintenanceEndpoint+'/batch/preview')); }
  else { button.emit('click'); await flush(); assert.equal(maintenanceRequests(f,'/batch/cancel').length,blocked ? 0 : 1); assert.equal(maintenanceRequests(f,'/batch/preview').length,1); }
  assert.doesNotMatch(f.nodes['router-batch-message'].textContent,/PRIVATE_/);
  assert.equal(maintenanceRequests(f,'/preview').length,0);
  assert.equal(maintenanceRequests(f,'/confirm').length,0);
});

for (const state of ['aligned','differences']) test('Batch dialog: observes completion and verifies inventory without extra controls / '+state, async () => {
  const f=maintenanceFixture({batch:true}); await chooseBatch(f); await f.click('maintenance-yes');
  assert.equal(f.nodes['maintenance-dialog'].open,true);
  assert.equal(f.nodes['maintenance-yes'].hidden,true);
  assert.equal(f.nodes['router-batch-status'].hidden,true);
  assert.equal(f.state.batchArea.querySelector('details').hidden,true);
  for (const job of f.state.maintenanceBatch.jobs) job.status='succeeded';
  f.state.changeComparison=value=>{
    value.state=state;
    if (state==='aligned') for (const row of value.report.rows) { row.issues=[];row.users=[{id:'*'+row.reference.deviceId,username:row.reference.username}]; }
  };
  f.state.time+=3000;await f.tick();
  assert.match(f.nodes['router-batch-details'].textContent,/Bestand noch nicht nachgeprüft/);
  await f.tick();
  assert.equal(f.nodes['maintenance-dialog'].open,true);
  assert.match(f.nodes['router-batch-details'].textContent,/Bestandsnachprüfung abgeschlossen/);
  assert.match(f.nodes['router-batch-details'].textContent,state==='aligned' ? /keine Abweichungen/ : /verbleibenden Abweichungen/);
  assert.equal(f.nodes['router-batch-results'].hidden,true);
  assert.equal(f.state.requests.filter(r=>r.url===endpoint+'/refresh').length,1);
  await f.click('maintenance-yes');await f.tick();
  assert.equal(maintenanceRequests(f,'/batch/preview').length,1);
  assert.equal(maintenanceRequests(f,'/batch/confirm').length,1);
  await f.click('maintenance-no');assert.equal(f.nodes['maintenance-dialog'].open,false);
});

test('Batch dialog: 429 preserves selection and pending verification, counts down and never replays confirmation', async () => {
  const f=maintenanceFixture({batch:true});await chooseBatch(f);await f.click('maintenance-yes');
  for (const job of f.state.maintenanceBatch.jobs) job.status='succeeded';
  const normal=f.state.handler;let attempts=0;
  f.state.handler=async (url,init)=>{
    if (url===endpoint+'/refresh' && ++attempts===1) return {ok:false,status:429,headers:{get:name=>name==='Retry-After' ? '30' : null},async json(){return {error:'Rate limited'};}};
    return normal(url,init);
  };
  f.state.changeComparison=value=>{value.state='aligned';for (const row of value.report.rows){row.issues=[];row.users=[{id:'*'+row.reference.deviceId,username:row.reference.username}];}};
  f.state.time+=3000;await f.tick();await f.tick();
  assert.equal(attempts,1);assert.equal(f.nodes['maintenance-dialog'].open,true);
  assert.match(f.nodes['router-batch-details'].textContent,/30 Sekunden/);
  assert.match(f.nodes['router-batch-selection'].textContent,/2 Eintrag/);
  assert.equal(f.nodes['router-batch-results'].hidden,true);
  assert.equal(f.nodes['router-batch-message'].hidden,true);
  assert.match(f.nodes['router-batch-details'].textContent,/Bestand noch nicht nachgeprüft/);
  f.state.time+=29000;await f.tick();
  assert.equal(attempts,1);assert.match(f.nodes['router-batch-details'].textContent,/1 Sekunden/);
  f.state.time+=1000;await f.tick();
  assert.equal(attempts,2);assert.match(f.nodes['router-batch-details'].textContent,/Bestandsnachprüfung abgeschlossen: keine Abweichungen/);
  assert.match(f.nodes['router-batch-selection'].textContent,/2 Eintrag/);
  assert.equal(f.nodes['router-batch-status'].hidden,true);
  assert.equal(f.state.batchArea.querySelector('details').hidden,true);
  assert.equal(maintenanceRequests(f,'/batch/preview').length,1);assert.equal(maintenanceRequests(f,'/batch/confirm').length,1);
  await f.tick();assert.equal(attempts,2);
});

test('Batch dialog: needs_review reopens the original receipt read-only through an existing action', async () => {
  const f=maintenanceFixture({batch:true});await chooseBatch(f);await f.click('maintenance-yes');
  for (const job of f.state.maintenanceBatch.jobs) job.status='needs_review';
  f.state.time+=3000;await f.tick();
  assert.match(f.nodes['router-batch-details'].textContent,/Auftrag ungeklärt/);
  await f.click('maintenance-no');const before=f.state.requests.length;
  await chooseBatch(f);
  assert.equal(f.nodes['maintenance-dialog'].open,true);assert.equal(f.nodes['maintenance-yes'].hidden,false);assert.match(f.nodes['maintenance-yes'].textContent,/Wartungssperren prüfen/);
  assert.match(f.nodes['router-batch-details'].textContent,/Ursprünglicher Sammelauftrag #60/);
  assert.match(f.nodes['router-batch-details'].textContent,/Keine erneute Ausführung/);
  assert.ok(f.state.requests.slice(before).some(r=>r.url===maintenanceEndpoint+'/batch?id=60' && r.init.method==='GET'));
  assert.ok(f.state.requests.slice(before).every(r=>r.init.method!=='POST'));
  assert.equal(maintenanceRequests(f,'/batch/preview').length,1);assert.equal(maintenanceRequests(f,'/batch/confirm').length,1);
});

for (const reason of ['CLEANUP_OPERATION_IN_PROGRESS',null,'PRIVATE_UNTRUSTED_REASON']) test('Cleanup preview failure: safe reason in shared dialog, no duplicate output or confirmation / '+reason, async () => {
  const f=maintenanceFixture({batch:true});await f.ready;
  for (const row of f.state.data.status.report.rows) row.users=[{id:'*'+row.reference.deviceId,username:row.reference.username}];
  const normal=f.state.handler,base='/api/maintenance/router-cleanup';let stored;
  f.state.handler=async (url,init)=>{
    if (!url.startsWith(base+'/batch')) return normal(url,init);
    if (url.endsWith('/preview')) { const body=JSON.parse(init.body);stored={id:'70',requestId:body.requestId,action:'delete_router',targets:body.targets,confirmed:false,canConfirm:false,digest:null,confirmationText:null,expiresAt:null,preview:null,jobs:body.targets.map((target,index)=>({id:'aaaaaaaa-1111-4111-8111-'+String(index+1).padStart(12,'0'),username:target.username,status:'failed',errorCode:'PREVIEW_FAILED',failureReason:reason}))}; }
    return response({executionEnabled:true,batch:stored});
  };
  await f.click('status-load');await chooseBatch(f,'delete_router');
  const canRelease=reason==='CLEANUP_OPERATION_IN_PROGRESS';
  assert.equal(f.nodes['maintenance-dialog'].open,true);assert.equal(f.nodes['maintenance-yes'].hidden,!canRelease);assert.equal(f.nodes['maintenance-yes'].disabled,!canRelease);if(canRelease)assert.match(f.nodes['maintenance-yes'].textContent,/Wartungssperren prüfen/);
  assert.match(f.nodes['router-batch-text'].textContent,/Keine Ausführung dieses Sammelauftrags bestätigt/);
  assert.equal(f.nodes['router-batch-results'].hidden,true);assert.equal(f.nodes['router-batch-message'].hidden,true);
  if (reason==='CLEANUP_OPERATION_IN_PROGRESS') assert.match(f.nodes['router-batch-details'].textContent,/Vorschau blockiert: offener oder ungeklärter Vorgang/);
  else assert.match(f.nodes['router-batch-details'].textContent,/Vorschau fehlgeschlagen/);
  assert.doesNotMatch(f.nodes['router-batch-details'].textContent,/PRIVATE_UNTRUSTED_REASON/);
  if(!canRelease)await f.click('maintenance-yes');await f.tick();f.nodes['maintenance-dialog'].emit('cancel');await flush();
  assert.equal(f.nodes['router-batch-results'].hidden,false);assert.equal(f.nodes['router-batch-message'].hidden,false);
  assert.equal(f.state.requests.filter(r=>r.url===base+'/batch/preview').length,1);
  assert.equal(f.state.requests.filter(r=>r.url===base+'/batch/confirm'||r.url===base+'/batch/cancel').length,0);
  assert.equal(f.state.batchArea.querySelectorAll('[data-router-batch-action]').length,5);
  assert.equal(f.nodes['router-batch-status'].hidden,true);assert.equal(f.state.batchArea.querySelector('details').hidden,true);
});

test('Cleanup status projection: only the exact stored preview blocker is public and GET stays read-only', async () => {
  const {createRouterCleanupBatchStore}=await import('../dist/admin-prod-src-router-cleanup-batch-store.js');
  const username='guest-2-24-abcdef12',childId='aaaaaaaa-1111-4111-8111-000000000001',requestId='11111111-1111-4111-8111-111111111111';
  for (const [status,errorCode,phase,reason,visible] of [['failed','PREVIEW_FAILED','preview','CLEANUP_OPERATION_IN_PROGRESS',true],['failed','PREVIEW_FAILED','preview','PRIVATE_REASON',false],['failed','PREVIEW_FAILED','execution','CLEANUP_OPERATION_IN_PROGRESS',false],['failed','OTHER_ERROR','preview','CLEANUP_OPERATION_IN_PROGRESS',false],['needs_review','EXECUTION_UNCONFIRMED','preview','CLEANUP_OPERATION_IN_PROGRESS',false]]) {
    const statements=[];
    const client={async query(command){statements.push(command.text);if(command.text.startsWith('SELECT id::text,metadata_json'))return {rows:[{id:'70',metadata_json:{schemaVersion:1,requestId,targets:[{kind:'router',username}],childIds:[childId],state:'preview'}}]};if(command.text.startsWith('SELECT id,requested_by,target_username'))return {rows:[{id:childId,requested_by:'fixture-admin',target_username:username,status,error_code:errorCode,claim_token:null,confirmed_digest:null,plan_json:null,plan_digest:null,plan_expires_at:null,result_json:{phase,reason,privateDetail:'PRIVATE_METADATA'}}]};if(/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(command.text))return {rows:[]};throw new Error('Unexpected SQL');},release(){}};
    const store=createRouterCleanupBatchStore({pool:{async connect(){return client;}},now:()=>1000000});
    const result=await store.getBatch('fixture-admin',{id:'70'});
    assert.equal(result.jobs[0].failureReason,visible?'CLEANUP_OPERATION_IN_PROGRESS':null);
    assert.equal(result.canConfirm,false);assert.equal(result.confirmed,false);assert.equal(result.jobs[0].status,status);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_REASON|PRIVATE_METADATA/);
    assert.match(statements[0],/READ ONLY/);assert.ok(statements.every(sql=>!/^(INSERT|UPDATE|DELETE|TRUNCATE)/.test(sql)));
  }
});

const forceUiBase='/api/maintenance/router-maintenance/force-release';
const forceUiRequests=(f,phase)=>f.state.requests.filter(r=>r.url===forceUiBase+'/'+phase);
async function forceUiFixture(options={}) {
  const f=maintenanceFixture({batch:true});await f.ready;const normal=f.state.handler;
  if(options.cleanup){const rows=f.state.data.status.report.rows;rows[0].users=[{id:'*24',username:rows[0].reference.username}];rows[0].reference.userId='*99';rows[0].issues=['router_id_changed'];}
  f.state.handler=async(url,init)=>{
    if(url===forceUiBase+'/preview'){
      if(f.state.holdForcePreview)await f.state.holdForcePreview;
      if(options.disabled||options.noBlocker)return {ok:false,status:options.disabled?503:409,async json(){return {error:options.disabled?'Zwangsfreigabe deaktiviert.':'Keine Wartungsblocker gefunden.'};}};
      const input=JSON.parse(init.body);assert.equal(init.headers['X-Guest-Admin-Action'],'preview-router-maintenance-force-release');assert.deepEqual(input.registrationIds,[2,3]);assert.equal(Object.hasOwn(input,'actor'),false);
      f.forceData={id:'100',requestId:input.requestId,registrationIds:input.registrationIds,items:input.registrationIds.map((registrationId,index)=>({id:String(51+index),registrationId,action:'restore_router',status:options.status||'needs_review',previousActor:'other-admin',version:'ab'.repeat(32)})),digest:'ef'.repeat(32),confirmationText:'WARTUNGSSPERREN FUER REGISTRIERUNGEN 2, 3 ZWANGSWEISE AUFHEBEN',expiresAt:f.state.time+60000,status:'awaiting_confirmation',canConfirm:true,releasedAt:null,originalSuccessClaimed:false};
      const data={scope:'maintenance',forceReleaseEnabled:true,release:structuredClone(f.forceData)};options.mutate?.(data);return response(data);
    }
    if(url===forceUiBase+'/confirm'){
      assert.equal(init.headers['X-Guest-Admin-Action'],'confirm-router-maintenance-force-release');assert.deepEqual(JSON.parse(init.body),{id:'100',digest:f.forceData.digest,confirmationText:f.forceData.confirmationText,confirmed:true});
      if(options.commit!==false){f.forceData={...f.forceData,status:'released',canConfirm:false,releasedAt:f.state.time};f.state.forceReleased=true;if(f.state.maintenanceBatch)for(const job of f.state.maintenanceBatch.jobs)job.status='cancelled';}
      if(options.lost)throw new Error('PRIVATE_FORCE_RESPONSE_LOST');return response({scope:'maintenance',forceReleaseEnabled:true,release:f.forceData});
    }
    if(url===forceUiBase+'?id=100'){assert.equal(init.method,'GET');return response({scope:'maintenance',forceReleaseEnabled:true,release:f.forceData});}
    if(options.cleanup&&url==='/api/maintenance/router-cleanup/batch/preview'){
      const body=JSON.parse(init.body);return response({executionEnabled:true,batch:{id:'70',requestId:body.requestId,action:'delete_router',targets:body.targets,confirmed:false,canConfirm:false,digest:null,confirmationText:null,expiresAt:null,preview:null,jobs:body.targets.map((target,index)=>({id:'aaaaaaaa-1111-4111-8111-'+String(index+1).padStart(12,'0'),username:target.username,status:'failed',errorCode:'PREVIEW_FAILED',failureReason:'CLEANUP_OPERATION_IN_PROGRESS'}))}});
    }
    if(!options.review&&!options.cleanup&&!f.state.forceReleased&&url===maintenanceEndpoint+'/batch/preview')return {ok:false,status:409,async json(){return {code:'MAINTENANCE_OPERATION_IN_PROGRESS',error:'Wartungsauftrag dieser Auswahl offen.'};}};
    return normal(url,init);
  };
  if(options.cleanup)await f.click('status-load');await chooseBatch(f,options.cleanup?'delete_router':'restore_router');
  if(options.review){await f.click('maintenance-yes');for(const job of f.state.maintenanceBatch.jobs)job.status='needs_review';f.state.time+=3000;await f.tick();}
  assert.equal(f.nodes['maintenance-dialog'].open,true);assert.equal(f.nodes['maintenance-yes'].hidden,false);assert.match(f.nodes['maintenance-yes'].textContent,/Wartungssperren prüfen/);return f;
}
for(const status of ['execution_pending','executing','needs_review'])test('Force UI: two separate explicit steps in the original dialog, exact selection, no original redispatch / '+status,async()=>{
  const f=await forceUiFixture({status}),dialog=f.nodes['maintenance-dialog'];assert.equal(forceUiRequests(f,'preview').length,0);assert.equal(forceUiRequests(f,'confirm').length,0);
  await f.click('maintenance-yes');assert.equal(f.nodes['maintenance-dialog'],dialog);assert.equal(forceUiRequests(f,'preview').length,1);assert.equal(forceUiRequests(f,'confirm').length,0);assert.equal(f.nodes['maintenance-yes'].disabled,false);assert.match(f.nodes['maintenance-yes'].textContent,/Ja, Wartungssperren zwangsweise aufheben/);assert.match(f.nodes['router-batch-details'].textContent,/Wartungsauftrag #51/);assert.match(f.nodes['router-batch-details'].textContent,/Registrierung #3/);
  await f.click('maintenance-yes');await f.click('maintenance-yes');await f.tick();assert.equal(forceUiRequests(f,'confirm').length,1);assert.equal(f.nodes['maintenance-yes'].hidden,true);assert.match(f.nodes['router-batch-text'].textContent,/ursprüngliche Auftrag gilt dadurch nicht als erfolgreich/);assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);assert.equal(maintenanceRequests(f,'/batch/preview').length,1);
  assert.equal(f.state.requests.filter(r=>r.url===endpoint+'/refresh').length,1);assert.equal(f.state.batchArea.querySelectorAll('[data-router-batch-action]').length,5);assert.equal(f.nodes['router-batch-status'].hidden,true);assert.equal(f.state.batchArea.querySelector('details').hidden,true);assert.equal(f.nodes['router-batch-message'].hidden,true);assert.equal(f.nodes['router-batch-results'].hidden,true);
  await f.click('maintenance-no');await chooseBatch(f);assert.equal(maintenanceRequests(f,'/batch/preview').length,2);assert.equal(maintenanceRequests(f,'/batch/confirm').length,0);
});
test('Force UI: cleanup blocker includes the whole selected registration scope, including a router-absent target',async()=>{
  const f=await forceUiFixture({cleanup:true});await f.click('maintenance-yes');assert.deepEqual(JSON.parse(forceUiRequests(f,'preview')[0].init.body).registrationIds,[2,3]);await f.click('maintenance-yes');assert.equal(forceUiRequests(f,'confirm').length,1);assert.equal(f.state.requests.filter(r=>r.url==='/api/maintenance/router-cleanup/batch/confirm').length,0);
});
test('Force UI: needs_review receipt is explicitly released without replaying its original confirmation',async()=>{
  const f=await forceUiFixture({review:true});await f.click('maintenance-yes');await f.click('maintenance-yes');assert.equal(forceUiRequests(f,'confirm').length,1);assert.equal(maintenanceRequests(f,'/batch/confirm').length,1);assert.equal(maintenanceRequests(f,'/batch/preview').length,1);assert.ok(f.state.maintenanceBatch.jobs.every(job=>job.status==='cancelled'));
});
for(const commit of [true,false])test('Force UI: lost response permits only explicit GET, never another confirmation / committed='+commit,async()=>{
  const f=await forceUiFixture({lost:true,commit});await f.click('maintenance-yes');await f.click('maintenance-yes');assert.match(f.nodes['maintenance-yes'].textContent,/Nur Freigabestatus lesen/);await f.tick();await f.tick();assert.equal(forceUiRequests(f,'confirm').length,1);assert.equal(f.state.requests.filter(r=>r.url===forceUiBase+'?id=100').length,0);
  await f.click('maintenance-yes');assert.equal(f.state.requests.filter(r=>r.url===forceUiBase+'?id=100').length,1);assert.equal(forceUiRequests(f,'confirm').length,1);assert.equal(forceUiRequests(f,'preview').length,1);if(commit)assert.equal(f.nodes['maintenance-yes'].hidden,true);else{assert.match(f.nodes['maintenance-yes'].textContent,/Neue Freigabevorschau/);assert.doesNotMatch(f.nodes['maintenance-yes'].textContent,/Ja, Wartungssperren/);}assert.doesNotMatch(f.nodes['router-batch-text'].textContent,/PRIVATE_/);
});
for(const kind of ['expired','selection'])test('Force UI: changed selection or expired approval cannot confirm / '+kind,async()=>{
  const f=await forceUiFixture();await f.click('maintenance-yes');if(kind==='expired'){f.state.time=f.forceData.expiresAt;await f.tick();}else{const box=f.nodes.issues.querySelector('[data-router-selection]');box.checked=false;box.emit('change');}assert.equal(f.nodes['maintenance-yes'].disabled,true);await f.click('maintenance-yes');assert.equal(forceUiRequests(f,'confirm').length,0);
});
for(const kind of ['scope','registrationIds','foreign-item','duplicate','request','digest','original-success','future','action','status'])test('Force UI: untrusted release response cannot enable confirmation / '+kind,async()=>{
  const f=await forceUiFixture({mutate(data){const value=data.release;if(kind==='scope')data.scope='other';if(kind==='registrationIds')value.registrationIds=[2,4];if(kind==='foreign-item')value.items[0].registrationId=99;if(kind==='duplicate')value.items[1].id=value.items[0].id;if(kind==='request')value.requestId='22222222-2222-4222-8222-222222222222';if(kind==='digest')value.digest='PRIVATE_INVALID_DIGEST';if(kind==='original-success')value.originalSuccessClaimed=true;if(kind==='future')value.expiresAt+=120001;if(kind==='action')value.items[0].action='delete_guest';if(kind==='status')value.items[0].status='succeeded';}});await f.click('maintenance-yes');assert.equal(forceUiRequests(f,'confirm').length,0);assert.ok(f.nodes['maintenance-yes'].disabled||!/Ja, Wartungssperren/.test(f.nodes['maintenance-yes'].textContent));assert.doesNotMatch(f.nodes['router-batch-text'].textContent,/PRIVATE_/);
});
test('Force UI: closing and reopening a release proposal neither confirms nor creates another proposal',async()=>{
  const f=await forceUiFixture();await f.click('maintenance-yes');await f.click('maintenance-no');await f.tick();await chooseBatch(f);assert.equal(f.nodes['maintenance-dialog'].open,true);assert.match(f.nodes['maintenance-yes'].textContent,/Ja, Wartungssperren/);assert.equal(forceUiRequests(f,'preview').length,1);assert.equal(forceUiRequests(f,'confirm').length,0);
});
for(const option of ['disabled','noBlocker'])test('Force UI: disabled backend or absent maintenance blocker never grants release / '+option,async()=>{
  const f=await forceUiFixture({[option]:true});await f.click('maintenance-yes');await f.tick();assert.equal(forceUiRequests(f,'preview').length,1);assert.equal(forceUiRequests(f,'confirm').length,0);assert.doesNotMatch(f.nodes['maintenance-yes'].textContent,/Ja, Wartungssperren/);assert.equal(f.state.forceReleased,undefined);
});
for(const reason of ['tab','lock'])test('Force UI: late release preview cannot reopen a closed or unauthorized dialog / '+reason,async()=>{
  const f=await forceUiFixture();let finish;f.state.holdForcePreview=new Promise(resolve=>{finish=resolve;});await f.click('maintenance-yes');if(reason==='tab')f.state.tabChange('day');else await f.click('auth-lock');finish();await flush();await flush();assert.equal(f.nodes['maintenance-dialog'].open,false);assert.equal(forceUiRequests(f,'confirm').length,0);if(reason==='lock'){assert.equal(f.nodes['router-workspace'].hidden,true);assert.equal(f.nodes['router-batch-details'].textContent,'');}
});

async function chooseMaintenance(f, action) {
  await f.ready;
  const selection = f.nodes.issues.querySelector('[data-router-selection]');
  selection.checked = true; selection.emit('change');
  const button = f.nodes.issues.querySelectorAll('[data-maintenance-action]').find(value => value.dataset.maintenanceAction === action);
  assert.ok(button, action); assert.equal(button.disabled, false);
  assert.equal(button.parentElement.hidden, false);
  button.emit('click'); await flush();
}

test('Maintenance integration: real controls are idle, grouped, capability-bound and use only existing timers', async () => {
  const f = maintenanceFixture(); await f.ready;
  assert.deepEqual(f.state.intervals.map(value => value.delay), [1000]);
  assert.ok(f.state.startupRequests.some(request => request.url === maintenanceEndpoint));
  assert.ok(f.state.startupRequests.every(request => request.init.method !== 'POST'));
  const buttons = f.nodes.issues.querySelectorAll('[data-maintenance-action]');
  assert.equal(buttons.length, 3);
  assert.deepEqual(buttons.map(value => value.textContent), ['Datenbank → Router','Router → Datenbank','Nur Datenbank löschen']);
  assert.ok(buttons.every(value => value.parentElement.hidden && !value.disabled));
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  f.state.capabilities = { executionEnabled: false, actions: [] };
  await f.click('status-load');
  assert.ok(f.nodes.issues.querySelectorAll('[data-maintenance-action]').every(value => value.disabled));
  assert.equal(maintenanceRequests(f, '/preview').length, 0);
});

for (const action of maintenanceActions) for (const choice of ['yes','no','escape','expired','leave','hidden','lost-response']) test('Maintenance integration: ' + action + ' / ' + choice, async () => {
  const f = maintenanceFixture(); await chooseMaintenance(f, action);
  assert.equal(f.nodes['maintenance-dialog'].open, true, f.nodes['maintenance-message'].textContent);
  assert.match(f.nodes['maintenance-scope'].textContent, /GESAMTE Registrierung #2 · 2 Gerät/);
  assert.match(f.nodes['maintenance-devices'].textContent, /Gerät #24/);
  assert.match(f.nodes['maintenance-devices'].textContent, /Gerät #26/);
  if (action === 'delete_database') assert.match(f.nodes['maintenance-scope'].textContent, /Routerzugänge bleiben bestehen/);
  if (action === 'adopt_router') assert.match(f.nodes['maintenance-scope'].textContent, /Router unverändert; kein Gastimport/);
  if (action === 'restore_router') assert.match(f.nodes['maintenance-scope'].textContent, /Ablaufzeit nicht verlängern/);
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
  const preview = maintenanceRequests(f, '/preview')[0];
  assert.equal(preview.init.headers['X-Guest-Admin-Action'], 'preview-router-maintenance');
  assert.deepEqual(JSON.parse(preview.init.body), { registrationId: 2, action, requestId: '11111111-1111-4111-8111-111111111111' });
  if (choice === 'escape') f.nodes['maintenance-dialog'].emit('cancel');
  else if (choice === 'leave') f.state.tabChange('day');
  else if (choice === 'hidden') f.state.hide();
  else if (choice === 'expired') {
    f.state.time = f.state.maintenanceJob.expiresAt; await f.tick();
    assert.equal(f.nodes['maintenance-yes'].disabled, true);
    await f.click('maintenance-yes'); await f.click('maintenance-no');
  } else {
    f.state.loseConfirmationResponse = choice === 'lost-response';
    await f.click(choice === 'no' ? 'maintenance-no' : 'maintenance-yes');
  }
  const accepted = ['yes','lost-response'].includes(choice);
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  assert.equal(maintenanceRequests(f, '/confirm').length, accepted ? 1 : 0);
  if (accepted) {
    const confirmation = maintenanceRequests(f, '/confirm')[0];
    assert.equal(confirmation.init.headers['X-Guest-Admin-Action'], 'confirm-router-maintenance');
    assert.deepEqual(JSON.parse(confirmation.init.body), { id: '51', digest: 'ab'.repeat(32),
      confirmationText: 'EXAKTE BESTAETIGUNG REGISTRIERUNG 2', confirmed: true });
    assert.doesNotMatch(f.nodes['maintenance-message'].textContent, /Serverseitiger Abschluss bestätigt/);
  }
  await f.click('maintenance-yes'); await f.tick(); await f.tick();
  assert.equal(maintenanceRequests(f, '/confirm').length, accepted ? 1 : 0);
  assert.equal(maintenanceRequests(f, '/preview').length, 1);
  assert.doesNotMatch(f.nodes['maintenance-message'].textContent, /PRIVATE_/);
});

for (const kind of ['incomplete','protected']) test('Maintenance integration: blocked registration cannot request a preview / ' + kind, async () => {
  const f = maintenanceFixture(); await f.ready;
  const row = f.state.data.status.report.rows[0];
  if (kind === 'incomplete') delete row.cookies;
  if (kind === 'protected') row.issues.push('protected_router_user');
  await f.click('status-load');
  const buttons = f.nodes.issues.querySelectorAll('[data-maintenance-action]');
  assert.equal(buttons.length, 3); assert.ok(buttons.every(value => value.disabled));
  for (const button of buttons) button.emit('click'); await flush();
  assert.equal(maintenanceRequests(f, '/preview').length, 0);
});

for (const kind of ['id','request','registration','action','digest','duplicate-device','foreign-effect','wrong-effect','confirmed','expired']) test('Maintenance integration: invalid or unconfirmable preview never enables execution / ' + kind, async () => {
  const f = maintenanceFixture();
  f.state.changePlan = value => {
    if (kind === 'id') value.id = '9223372036854775808';
    if (kind === 'request') value.requestId = '22222222-2222-4222-8222-222222222222';
    if (kind === 'registration') value.registrationId = 3;
    if (kind === 'action') value.action = 'delete_database';
    if (kind === 'digest') value.digest = 'invalid';
    if (kind === 'duplicate-device') value.deviceIds = [24,24];
    if (kind === 'foreign-effect') value.effects[0].username = 'guest-3-24-abcdef12';
    if (kind === 'wrong-effect') value.effects[0].effect = 'create_router_account';
    if (kind === 'confirmed') value.confirmed = true;
    if (kind === 'expired') { value.createdAt -= 60001; value.expiresAt = f.state.time; }
  };
  await chooseMaintenance(f, 'adopt_router');
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  await f.click('maintenance-yes'); await f.tick();
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
});

for (const kind of ['stale','unknown','unchanged']) test('Maintenance integration: nonfresh comparison stops before preview / ' + kind, async () => {
  const f = maintenanceFixture(); await f.ready;
  const previous = f.state.data.status.checkedAt;
  f.state.changeComparison = value => {
    if (kind === 'stale') value.checkedAt = f.state.time - 120000;
    if (kind === 'unknown') { value.state = 'unknown'; value.report = null; }
    if (kind === 'unchanged') value.checkedAt = previous;
  };
  await chooseMaintenance(f, 'restore_router');
  assert.equal(maintenanceRequests(f, '/preview').length, 0);
  assert.equal(f.nodes['maintenance-dialog'].open, false);
});

test('Maintenance integration: a genuinely running comparison waits before preview and never confirms automatically', async () => {
  const f = maintenanceFixture(); await f.ready;
  f.state.changeComparison = value => { value.state = 'in_progress'; value.checking = true; };
  await chooseMaintenance(f, 'restore_router');
  assert.equal(maintenanceRequests(f, '/preview').length, 0);
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  assert.equal(f.state.timeouts.length, 1);
  f.state.data.status.checking = false;
  f.state.timeouts.shift().callback(); await flush();
  assert.equal(maintenanceRequests(f, '/preview').length, 1);
  assert.equal(f.nodes['maintenance-dialog'].open, true);
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
  await f.click('maintenance-no');
});

for (const state of ['in_progress','needs_review']) for (const action of maintenanceActions) test('Maintenance integration: completed mixed inventory reaches individual preview / ' + state + ' / ' + action, async () => {
  const f = maintenanceFixture();
  f.state.changeComparison = value => { value.state = state; value.checking = false; };
  await chooseMaintenance(f, action);
  assert.equal(maintenanceRequests(f, '/preview').length, 1);
  assert.equal(f.nodes['maintenance-dialog'].open, true);
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
  await f.click('maintenance-no');
});

for (const action of maintenanceActions) test('Maintenance integration: selected guest blocker is decided server-side without confirmation / ' + action, async () => {
  const f = maintenanceFixture(); await f.ready;
  const row = f.state.data.status.report.rows[0];
  f.state.data.status.observations = [{ reference: row.reference, source: 'activation', operationStatus: 'pending', inProgress: true, requiresReview: false }];
  const normal = f.state.handler;
  f.state.handler = async (url, init) => url === maintenanceEndpoint + '/preview'
    ? { ok: false, status: 409, async json() { return { error: 'Vorgang dieses Gasts noch offen.' }; } }
    : normal(url, init);
  await f.click('status-load');
  await chooseMaintenance(f, action);
  assert.equal(maintenanceRequests(f, '/preview').length, 1);
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  assert.match(f.nodes['maintenance-message'].textContent, /Vorgang dieses Gasts/);
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
});

for (const kind of ['users','sessions','cookies','empty','protected','incomplete']) test('Router-only selection: known active target is explicit and never writes on render / ' + kind, async () => {
  const f = takeoverFixture(true); await f.ready;
  const row = f.state.data.status.report.rows[0];
  row.reference.expectedPresence = 'present'; row.issues = [];
  row.users = []; row.sessions = []; row.cookies = [];
  if (['users','sessions','cookies'].includes(kind)) row[kind] = [{ id: '*3', username: row.reference.username }];
  if (kind === 'protected') { row.users = [{ id: '*0', username: row.reference.username }]; row.issues = ['protected_router_user']; }
  if (kind === 'incomplete') { row.users = [{ id: '*3', username: row.reference.username }]; delete row.cookies; }
  await f.click('status-load');
  const buttons = f.nodes.issues.querySelectorAll('[data-cleanup-row-preview]');
  assert.equal(buttons.length, ['users','sessions','cookies','empty'].includes(kind) ? 1 : 0);
  if (buttons.length) {
    assert.match(buttons[0].textContent, /^Nur Router löschen/);
    assert.equal(buttons[0].parentElement.hidden, true);
    assert.equal(buttons[0].disabled, false);
  }
  assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 0);
  if (buttons.length) {
    const selection = f.nodes.issues.querySelector('[data-router-selection]');
    selection.checked = true; selection.emit('change');
    assert.equal(buttons[0].parentElement.hidden, false);
    buttons[0].emit('click'); await flush();
    const previews = f.state.requests.filter(request => request.url === '/api/maintenance/router-cleanup/preview');
    assert.equal(previews.length, 1);
    assert.equal(previews[0].init.headers['X-Guest-Admin-Action'], 'preview-router-cleanup');
    assert.deepEqual(JSON.parse(previews[0].init.body), { requestId: '11111111-1111-4111-8111-111111111111', username: row.reference.username });
    assert.equal(f.state.requests.filter(request => request.url.endsWith('/confirm')).length, 0);
    assert.equal(f.state.requests.filter(request => request.init.method === 'POST').length, 1);
  }
});

for (const issue of ['conflicting_database_reference','router_id_changed','duplicate_router_username']) test('Cleanup conflict: previews stay reachable and rejection never confirms / ' + issue, async () => {
  const f = takeoverFixture(true); await f.ready;
  const row = f.state.data.status.report.rows[0];
  row.users = [{ id: '*3', username: row.reference.username }];
  row.issues = [issue];
  await f.click('status-load');
  const button = f.nodes.issues.querySelector('[data-cleanup-row-preview]');
  assert.ok(button);
  assert.equal(button.disabled, false);
  const selection = f.nodes.issues.querySelector('[data-router-selection]');
  selection.checked = true; selection.emit('change');
  assert.equal(button.parentElement.hidden, false);
  button.emit('click'); await flush();
  assert.equal(f.state.requests.filter(value => value.url === '/api/maintenance/router-cleanup/preview').length, 1);
  assert.equal(f.state.requests.filter(value => value.url.endsWith('/confirm')).length, 0);
  const g = takeoverFixture(true); await g.ready;
  g.state.data.status.report.rows[0].issues = [issue];
  g.state.previewRejected = true;
  await g.click('status-load');
  await chooseTakeover(g);
  assert.equal(g.state.requests.filter(value => value.url === takeoverEndpoint + '/preview').length, 1);
  assert.equal(g.nodes['takeover-dialog'].open, false);
  assert.equal(takeoverConfirmations(g).length, 0);
});

test('Router-only dialog: warning preserves the distinction between WLAN removal and database state', () => {
  assert.match(markup, /Das beendet auch einen noch aktiven WLAN-Zugang/);
  assert.match(markup, /Gastdaten und Zugangsstatus in der Datenbank bleiben unverändert/);
});

test('Maintenance integration: locking closes the dialog and removes preview data without confirmation', async () => {
  const f = maintenanceFixture(); await chooseMaintenance(f, 'delete_database');
  await f.click('auth-lock'); await f.click('maintenance-yes');
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  for (const key of ['text','scope','devices','effects']) assert.equal(f.nodes['maintenance-' + key].textContent, '');
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
});

test('Maintenance integration: delayed preview cannot reopen a dialog after leaving the tab', async () => {
  const f = maintenanceFixture(); let release;
  f.state.holdPreview = new Promise(resolve => { release = resolve; });
  await chooseMaintenance(f, 'restore_router'); f.state.tabChange('day');
  release(); await flush();
  assert.equal(f.nodes['maintenance-dialog'].open, false);
  assert.equal(maintenanceRequests(f, '/confirm').length, 0);
});

for (const action of maintenanceActions) test('Maintenance progress: accepted jobs stay busy until observed completion / ' + action, async () => {
  const f = maintenanceFixture(); await chooseMaintenance(f, action); await f.click('maintenance-yes');
  assert.equal(f.nodes['maintenance-status'].attributes['aria-busy'], 'true'); assert.equal(f.nodes.refresh.disabled, false);
  assert.ok(f.nodes.issues.querySelectorAll('[data-maintenance-action]').every(button => button.disabled));
  f.state.time += 5000; await f.tick();
  assert.equal(maintenanceRequests(f, '?id=51').length, 1); assert.equal(maintenanceRequests(f, '?id=51')[0].init.method, 'GET');
  f.state.maintenanceJob.status = 'executing'; f.state.time += 5000; await f.tick();
  assert.match(f.nodes['maintenance-status'].textContent, /Änderung wird umgesetzt/);
  f.state.maintenanceJob.status = 'succeeded'; f.state.time += 5000; await f.tick(); await f.tick();
  assert.equal(f.nodes['maintenance-status'].attributes['aria-busy'], 'false'); assert.match(f.nodes['maintenance-message'].textContent, /Serverseitiger Abschluss bestätigt/);
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 2);
  const done = f.state.requests.length; await f.tick(); await f.tick(); assert.equal(f.state.requests.length, done);
  assert.equal(maintenanceRequests(f, '/preview').length, 1); assert.equal(maintenanceRequests(f, '/confirm').length, 1);
});

test('Router cleanup progress: GET observation keeps writes single-shot and refreshes the completed result', async () => {
  const f = cleanupResultFixture({ status: 'execution_pending', result: null }); await f.ready;
  assert.equal(f.nodes.refresh.disabled, false); assert.equal(f.nodes.refresh.attributes['aria-busy'], 'false');
  f.state.time += 5000; await f.tick();
  assert.ok(f.state.requests.some(value => value.url.startsWith('/api/maintenance/router-cleanup?id=') && value.init.method !== 'POST'));
  f.state.cleanupJob.status = 'executing'; f.state.time += 5000; await f.tick();
  assert.match(f.nodes['cleanup-live'].textContent, /Bereinigung läuft/);
  f.state.cleanupJob = { ...f.state.cleanupJob, status: 'succeeded', result: { removed: 1, auditConfirmed: true } }; f.state.time += 5000; f.state.data.status.checkedAt = f.state.time; await f.tick(); await f.tick();
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 1);
  assert.equal(f.nodes['cleanup-live'].hidden, true); assert.equal(f.nodes.refresh.attributes['aria-busy'], 'false');
  assert.equal(f.state.requests.filter(value => value.init.method === 'POST' && value.url !== endpoint + '/refresh').length, 0);
});

test('Guest deletion progress: selected row stays busy, GET observes completion and deletion is never replayed', async () => {
  const f = takeoverFixture(true); await f.ready; const button = f.nodes.issues.querySelector('[data-takeover-row]');
  button.emit('click'); await flush(); await f.click('takeover-yes');
  const active = f.nodes.issues.querySelector('[data-takeover-row]'); assert.ok(active); assert.equal(active.attributes['aria-busy'], 'true'); assert.equal(active.disabled, true);
  f.state.time += 5000; await f.tick();
  assert.ok(f.state.requests.some(value => value.url === takeoverEndpoint + '?id=31' && value.init.method === 'GET'));
  f.state.job.status = 'executing'; f.state.time += 5000; await f.tick();
  assert.match(f.nodes['takeover-message'].textContent, /Löschung läuft/);
  f.state.job = { ...f.state.job, status: 'succeeded', result: { devicesRemoved: 1 } }; f.state.time += 5000; f.state.data.status = { ...f.state.data.status, state: 'aligned', checkedAt: f.state.time, report: { rows: [], orphans: [] } }; await f.tick(); await f.tick();
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 2);
  assert.equal(f.nodes['takeover-message'].textContent, ''); assert.equal(f.nodes.refresh.attributes['aria-busy'], 'false');
  assert.equal(takeoverConfirmations(f).length, 1); assert.equal(f.state.requests.filter(value => value.url === takeoverEndpoint + '/preview').length, 1);
});

for (const action of maintenanceActions) test('Router refresh: pending maintenance permits explicit inventory refresh without redispatch / ' + action, async () => {
  const f = maintenanceFixture(); await chooseMaintenance(f,action); await f.click('maintenance-yes');
  assert.equal(f.nodes.refresh.disabled,false); assert.equal(f.state.maintenanceJob.status,'execution_pending');
  await f.click('refresh');
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,2);
  assert.equal(maintenanceRequests(f,'/preview').length,1); assert.equal(maintenanceRequests(f,'/confirm').length,1);
  assert.equal(f.state.maintenanceJob.status,'execution_pending'); assert.equal(f.nodes.refresh.disabled,false);
  assert.ok(f.nodes.issues.querySelectorAll('[data-maintenance-action]').every(button => button.disabled));
});
test('Router refresh: transport failure permits a deliberate retry without page reload or automatic POST', async () => {
  const f = fixture(); await f.open();
  f.state.handler = async (_url,init) => { if (init.method === 'POST') throw new Error('PRIVATE_REFRESH_FAILURE'); return response(payload()); };
  await f.click('refresh'); assert.equal(f.nodes.refresh.disabled,false);
  await f.tick(); await f.tick(); assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,1);
  f.state.handler = null; await f.click('refresh');
  assert.equal(f.state.requests.filter(request => request.url === endpoint + '/refresh').length,2); assert.equal(f.nodes.refresh.disabled,false);
  assert.doesNotMatch(f.nodes.status.textContent,/PRIVATE_/);
});
test('Maintenance integration: manual completion checks remain available before the next automatic poll', async () => {
  const f = maintenanceFixture(); await chooseMaintenance(f, 'restore_router');
  await f.click('maintenance-yes');
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 1);
  f.state.maintenanceJob = { ...f.state.maintenanceJob, status: 'succeeded' };
  const before = f.state.requests.length;
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.state.requests.length, before);
  await f.click('maintenance-status');
  assert.match(f.nodes['maintenance-message'].textContent, /Serverseitiger Abschluss bestätigt/);
  assert.equal(f.state.requests.filter(value => value.url === endpoint + '/refresh').length, 1);
  assert.equal(maintenanceRequests(f, '/confirm').length, 1);
  assert.equal(maintenanceRequests(f, '/preview').length, 1);
  assert.ok(f.state.requests.some(value => value.url === maintenanceEndpoint + '?id=51' && value.init.method === 'GET'));
});
