import { readServerSource } from './server-source.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { accessResumeBrowserScript } from '../dist/admin-prod-src-html.js';
import { adminI18n } from './i18n-test-globals.mjs';

const built = readServerSource('js');
const a = built.indexOf('function historyPanelHtml('), b = built.indexOf('function dashboardHtml(', a);
const c = built.indexOf('\n// views-end', b);
assert.ok(a >= 0 && b > a && c > b);
const historyHtml = new Function(built.slice(a, b) + ';return historyPanelHtml();')();
const html = new Function('config', 'process', 'escapeHtml', 'guestPanelHtml', 'historyPanelHtml',
  built.slice(b, c) + ';return dashboardBrowserScript();')(
  { qr: { autoRefreshSeconds: 5 } }, { env: {} }, value => value, () => '', () => historyHtml);
const code = html;
new Script(code);
function segment(first, last) {
  const start = code.indexOf(first), end = code.indexOf(last, start);
  assert.ok(start >= 0 && end > start, first);
  return code.slice(start, end);
}
const controller = segment('function accessTypeLabel(', 'function methodLabel(') +
  segment('function setDetailField(', 'function selectAdminTool(') +
  segment('function selectAdminTool(', 'function showHistoryList(') +
  segment('function renderHistoryDetail(', 'async function refreshGuestAccessTypes(');
const fields = ['method', 'fullName', 'email', 'phone', 'registrationId', 'tokenId',
  'accessType', 'accessDuration', 'tokenStatus', 'tokenCreatedAt', 'tokenExpiresAt', 'consumedAt',
  'pairingSessionId', 'claimedClientMac', 'claimedClientIp', 'claimedDeviceId'];
const camel = name => name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());

class ElementDouble {
  constructor(attributes = {}) {
    this.attributes = { ...attributes }; this.dataset = {}; this.children = []; this.parentElement = null;
    this.listeners = {}; this.hidden = false; this.disabled = false; this.open = false; this.value = ''; this._text = '';
    this.className = ''; this.focused = false;
    this.classList = { remove: name => { this.className = this.className.split(/\s+/).filter(item => item !== name).join(' '); } };
    for (const [key, value] of Object.entries(attributes)) if (key.startsWith('data-')) this.dataset[camel(key.slice(5))] = value;
  }
  get childNodes() { return this.children; }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] ?? null; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this._text = String(value ?? ''); }
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof ElementDouble, 'Unexpected missing or non-element node');
      if (node.parentElement) node.parentElement.children.splice(node.parentElement.children.indexOf(node), 1);
      node.parentElement = this; this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentElement = null;
    this.children = []; this._text = ''; this.append(...nodes);
  }
  matches(selector) {
    const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    assert.ok(match, 'Unsupported fixture selector: ' + selector);
    const value = match[1].startsWith('data-') ? this.dataset[camel(match[1].slice(5))] : this.attributes[match[1]];
    return match[2] === undefined ? value !== undefined : value === match[2];
  }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value); }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  emit(type, event = {}) { for (const listener of this.listeners[type] ?? []) listener(event); }
  focus() { this.focused = true; }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
}

function fixture() {
  const make = attributes => new ElementDouble(attributes);
  const document = make({}), panel = make({ 'data-history-panel': '' }); document.append(panel);
  document.createElement = () => make({});
  const list = make({ 'data-history-list-view': '' }), view = make({ 'data-history-detail-view': '' }); panel.append(list, view);
  const tools = make({ 'data-admin-tools': '' }), status = make({ 'data-admin-tools-status': '' }); view.append(tools);
  const buttons = ['name', 'access', 'revoke', 'delete'].map(key => make({ 'data-admin-tool': key }));
  const panels = make({ 'data-admin-panels': '' }); tools.append(status, ...buttons, panels);
  panels.append(make({ 'data-admin-pane': 'name' }), make({ 'data-admin-pane': 'access' }));
  const name = make({ 'data-host-guest-name-section': '' }), editor = make({ 'data-host-guest-name-editor': '' });
  const save = make({ 'data-host-guest-name-save': '' }), clear = make({ 'data-host-guest-name-clear': '' });
  name.append(editor, save, clear, make({ 'data-host-guest-name-message': '' }));
  const extension = make({ 'data-access-extension': '' }), reactivation = make({ 'data-access-reactivation': '' });
  const holiday = make({ 'data-holiday-approval': '' });
  const revocation = make({ 'data-access-revocation': '' }), revoke = make({ 'data-access-revocation-button': '' });
  const deletion = make({ 'data-guest-deletion-button': '' }), hint = make({}); hint.textContent = 'Deletion information retained';
  revocation.append(make({}), make({}), make({ 'data-access-revocation-status': '' }), revoke, deletion, hint);
  const information = make({}), sms = make({ 'data-sms-challenge': '' }), clients = make({ 'data-client-details': '' });
  information.append(...fields.map(key => make({ 'data-detail-field': key })));
  view.append(name, holiday, extension, reactivation, revocation, information, sms, clients,
    make({ 'data-detail-title': '' }), make({ 'data-detail-status': '' }), make({ 'data-detail-expiry-label': '' }));
  let requests = 0;
  const create = new Function('document', 'fetch', 'formatDate', 'methodLabel', 'statusLabel', 'accessTypeLabel',
    'accessDurationLabel', 'selectExtensionRegistration', 'selectReactivationRegistration', 'refreshRevocationStatus',
    'selectHolidayRegistration', 'holidayPending',
    'let selectedHistoryId=null,adminDetailLifecycle=null,activeAdminTool="name",revocationRegistrationId=null,' +
    'revocationStatus=null,revocationOperationType=null,revocationBusy=false,extensionState=null,extensionBusy=false,' +
    'reactivationState=null,reactivationBusy=false,holidayState=null,holidayBusy=false;' + controller +
    ';return {init:initializeAdminTools,open:renderHistoryDetail,select:selectAdminTool,refresh:renderAdminTools,' +
    'active:()=>activeAdminTool,update(value){if("extensionState" in value)extensionState=value.extensionState;' +
    'if("reactivationState" in value)reactivationState=value.reactivationState;' +
    'if("revocationStatus" in value)revocationStatus=value.revocationStatus;' +
    'if("revocationOperationType" in value)revocationOperationType=value.revocationOperationType;renderAdminTools();}};');
  const api = create(document, () => { requests++; throw new Error('Unexpected API request'); },
    value => String(value ?? ''), String, String, String, String, () => {}, () => {}, async () => {},
    () => {}, () => false);
  return { document, view, tools, status, buttons, panels, name, editor, save, clear, extension, reactivation,
    revocation, revoke, deletion, hint, information, sms, clients, api, requests: () => requests };
}
const row = { historyId: 'token-69', method: 'qr', tokenId: 69, registrationId: 7,
  accessType: 'day', accessDurationHours: 24, tokenStatus: 'active', hostGuestName: 'Mama',
  fullName: 'Fixture Guest', email: 'guest@example.invalid', phone: null, pairingSessionId: 3,
  claimedDeviceId: 2, claimedClientMac: 'FIXTURE_MAC', claimedClientIp: '192.0.2.1' };

function renderBusyCase(kind, status) {
  const button = new ElementDouble(), section = new ElementDouble(), select = new ElementDouble(); select.value = '24';
  section.querySelector = () => new ElementDouble();
  const expiry = new Date(Date.now() + 3600000).toISOString();
  const state = { status: 'verified', access_revoked_at: null, has_active_access: true, can_reactivate: true, within_retention: true, can_resume: true, expires_at: expiry, operation: status && status !== 'busy' ? { status, new_expires_at: expiry } : null };
  const blockedFetch = () => assert.fail('Rendering must not contact any backend');
  let source, bindings, invoke;
  if (kind === 'resume') {
    const resume = accessResumeBrowserScript(), start = resume.indexOf('function render()'), end = resume.indexOf('async function refresh()', start);
    assert.ok(start >= 0 && end > start);
    source = resume.slice(start, end); bindings = { selected: '7', requests: new Map(), state, busy: status === 'busy', button, section, deadline: new ElementDouble(), message: new ElementDouble(), fetch: blockedFetch };
    invoke = 'render();';
  } else {
    const title = kind === 'extension' ? 'Extension' : 'Reactivation';
    source = segment('function render' + title + 'State()', 'async function refresh' + title + 'State()');
    bindings = { [kind + 'State']: state, [kind + 'Busy']: status === 'busy', [kind + 'Request']: null, [kind + 'Button']: button, [kind + 'Select']: select, [kind + 'Section']: section, reactivationRegistrationId: 7, renderAdminTools() {}, formatDate: value => String(value ?? ''), fetch: blockedFetch };
    bindings[kind + 'Message'] = new ElementDouble();
    invoke = 'render' + title + 'State();';
  }
  new Function(...Object.keys(bindings), source + invoke)(...Object.values(bindings));
  return button;
}
for (const kind of ['extension','reactivation','resume']) for (const status of [null,'pending','retry_pending','needs_review','succeeded','cancelled','busy']) test('Admin progress: ' + kind + ' / ' + status, () => {
  const button = renderBusyCase(kind, status);
  assert.equal(button.attributes['aria-busy'], String(['pending','retry_pending','busy'].includes(status)));
  if (status === 'needs_review') assert.equal(button.disabled, true);
});

test('Admin details UI: all information fields and the independent SMS slot remain in the markup', () => {
  assert.deepEqual([...historyHtml.matchAll(/data-detail-field="([^"]+)"/g)].map(match => match[1]), fields);
  assert.equal((historyHtml.match(/data-admin-tool=/g) ?? []).length, 4);
  const end = historyHtml.indexOf('</details>');
  assert.ok(historyHtml.indexOf('data-sms-challenge') > end);
  assert.ok(historyHtml.indexOf('data-client-details') > end);
  assert.equal((code.match(/\binitializeAdminTools\(\);/g) ?? []).length, 1);
  assert.match(code, /const historyPanel = document\.querySelector\("\[data-history-panel\]"\);\s*initializeAdminTools\(\);/);
});

for (const mode of ['success','http-error','network-error']) test('Admin QR spinner: single request and reset / ' + mode, async () => {
  const button = new ElementDouble(), message = new ElementDouble();
  button.textContent = 'QR ausstellen';
  const fields = { '[data-issue]': button, '[data-message]': message, '[data-host-guest-name]': { value: 'Fixture guest' }, '[data-qr-box]': {} };
  let finish, fail, calls = 0;
  const waiting = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const factory = new Function('document','fetch','setMessage','displayedQrTokenIds','guestState','renderGuestLifecycle','loadGuestLifecycle','currentTab','loadHistory', segment('async function issueQr(', 'function historyFilters(') + ';return issueQr;');
  const run = factory({ querySelector: () => ({ querySelector: key => fields[key] }) }, (url, init) => { calls++; assert.equal(url, '/api/issue/day'); assert.equal(init.method, 'POST'); return waiting; }, (node, text) => { node.textContent = text; }, new Map(), new Map(), () => {}, async () => null, 'day', async () => {});
  const first = run('day');
  assert.equal(button.attributes['aria-busy'], 'true'); assert.equal(button.disabled, true);
  await run('day'); assert.equal(calls, 1);
  if (mode === 'network-error') fail(new Error('Fixture network failure')); else finish({ ok: mode === 'success', async json() { return { tokenId: 69, qrSvg: '<svg></svg>', error: 'Fixture rejection' }; } });
  await first;
  assert.equal(button.attributes['aria-busy'], 'false'); assert.equal(button.disabled, false); assert.equal(button.textContent, 'QR ausstellen');
  assert.equal(calls, 1);
});

test('Admin details UI: initialization moves the original forms without losing handlers or information', () => {
  const f = fixture(), listener = () => {}; f.save.addEventListener('click', listener); f.api.init();
  assert.equal(f.name.parentElement.dataset.adminPane, 'name');
  assert.equal(f.extension.parentElement.dataset.adminPane, 'access');
  assert.equal(f.reactivation.parentElement.dataset.adminPane, 'access');
  assert.equal(f.revocation.querySelector('[data-guest-deletion-button]'), f.deletion);
  assert.equal(f.deletion.parentElement.dataset.adminPane, 'delete');
  assert.equal(f.revoke.parentElement.dataset.adminPane, 'revoke');
  assert.equal(f.deletion.nextElementSibling, f.hint);
  assert.equal(f.save.listeners.click[0], listener);
  for (const node of [f.information, f.sms, f.clients]) assert.equal(f.tools.contains(node), false);
  assert.equal(f.tools.open, false); assert.equal(f.requests(), 0);
});

for (const method of ['unclaimed-qr','qr','email','sms']) for (const choice of ['save','clear']) for (const mode of ['success','failure']) test('Admin name spinner: selected button, single PATCH and reset / ' + method + '/' + choice + '/' + mode, async () => {
  const save = new ElementDouble(), clear = new ElementDouble(), message = new ElementDouble();
  save.textContent = 'Speichern'; clear.textContent = 'Name entfernen';
  let finish, calls = 0;
  const waiting = new Promise(resolve => { finish = resolve; });
  const factory = new Function('fetch','saveButton','clearButton','editorMessage','setMessage','lifecycle','renderHistoryDetail','loadHistory','selectedHistoryId','editor','panel','setDetailField','historyItemsById', segment('async function saveHostGuestName(', 'saveButton.onclick =') + ';return saveHostGuestName;');
  const value = choice === 'clear' ? '' : 'Fixture guest', active = choice === 'clear' ? clear : save;
  const entry = { historyId: 'name-fixture', tokenId: method === 'email' || method === 'sms' ? null : 69, registrationId: method === 'unclaimed-qr' ? null : 7 };
  const editor = new ElementDouble(), updated = [];
  const run = factory((url, init) => {
    calls++; assert.equal(url, entry.registrationId ? '/api/registrations/7/name' : '/api/history/69/host-guest-name');
    assert.equal(init.method, 'PATCH'); assert.equal(init.headers['X-Guest-Admin-Action'], 'update-name');
    assert.deepEqual(JSON.parse(init.body), entry.registrationId ? { name: value } : { hostGuestName: value });
    return waiting;
  }, save, clear, message, (node, text) => { node.textContent = text; }, entry,
  () => assert.fail('Saving a name must not reset access-operation state'), async () => {}, entry.historyId,
  editor, {}, (_panel, field, text) => updated.push([field, text]), new Map());
  const first = run(value, active);
  assert.equal(active.attributes['aria-busy'], 'true'); assert.equal(save.disabled, true); assert.equal(clear.disabled, true);
  await run(value, active); assert.equal(calls, 1);
  finish({ ok: mode === 'success', async json() { return { fullName: value || null, hostGuestName: value || null, error: 'Fixture rejection' }; } });
  await first;
  assert.equal(active.attributes['aria-busy'], 'false'); assert.equal(save.textContent, 'Speichern'); assert.equal(clear.textContent, 'Name entfernen');
  if (mode === 'success') { assert.equal(editor.value, value); assert.deepEqual(updated, [['fullName', value || null]]); }
  assert.equal(save.disabled, false); assert.equal(clear.disabled, false);
  assert.match(code, /void saveHostGuestName\("", clearButton\)/);
});

test('Admin details UI: original access and extended total duration remain distinct', () => {
  const f = fixture(); f.api.init();
  const field = name => f.document.querySelector('[data-detail-field="' + name + '"]').textContent;
  const entry = { ...row, consumedAt: '2026-10-31T13:52:27.000Z', accessExpiresAt: '2026-11-06T13:52:27.000Z' };
  f.api.open(entry);
  assert.equal(field('accessType'), 'Tagesgast, 24 Stunden');
  assert.equal(field('accessDuration'), '6 Tage');
  assert.equal(field('tokenExpiresAt'), entry.accessExpiresAt);
  f.api.open({ ...entry, accessExpiresAt: '2026-11-07T15:22:27.000Z' });
  assert.equal(field('accessDuration'), '7 Tage 1 Stunde 30 Minuten');
  f.api.open({ ...entry, consumedAt: null });
  assert.equal(field('accessDuration'), 'Noch nicht bestimmbar');
  f.api.open({ ...entry, accessExpiresAt: 'invalid' });
  assert.equal(field('accessDuration'), 'Noch nicht bestimmbar');
  assert.equal(f.requests(), 0);
  assert.match(historyHtml, /<dt>Ursprünglicher Zugang<\/dt>/);
  assert.match(historyHtml, /<dt>Aktuelle Gesamtdauer<\/dt>/);
});
test('Admin details UI: tab changes and status refresh preserve unsaved input and perform no action', () => {
  const f = fixture(); f.api.init(); f.api.open(row); f.tools.open = true; f.editor.value = 'Unsaved input';
  for (const key of ['access', 'revoke', 'delete', 'name']) {
    f.api.select(key); assert.equal(f.api.active(), key);
    assert.deepEqual(f.tools.querySelectorAll('[data-admin-pane]').filter(pane => !pane.hidden).map(pane => pane.dataset.adminPane), [key]);
  }
  f.api.select('access'); f.api.update({ extensionState: { operation: { status: 'pending' } } });
  assert.equal(f.api.active(), 'access'); assert.equal(f.editor.value, 'Unsaved input');
  assert.equal(f.tools.open, true); assert.equal(f.requests(), 0);
});

test('Admin details UI: keyboard navigation updates selection and focus', () => {
  const f = fixture(); f.api.init(); f.api.open(row); let prevented = 0;
  const key = value => ({ key: value, preventDefault() { prevented++; } });
  f.buttons[0].emit('keydown', key('ArrowRight')); assert.equal(f.api.active(), 'access'); assert.equal(f.buttons[1].focused, true);
  f.buttons[1].emit('keydown', key('End')); assert.equal(f.api.active(), 'delete');
  f.buttons[3].emit('keydown', key('Home')); assert.equal(f.api.active(), 'name');
  assert.equal(prevented, 3); assert.equal(f.requests(), 0);
});

test('Admin details UI: available tabs follow QR and registration references', () => {
  const f = fixture(); f.api.init();
  f.api.open({ ...row, registrationId: null });
  assert.equal(f.buttons[0].disabled, false); assert.ok(f.buttons.slice(1).every(button => button.disabled));
  f.api.open({ ...row, historyId: 'reg-8', method: 'email', tokenId: null });
  assert.equal(f.buttons[0].disabled, false); assert.equal(f.api.active(), 'name');
  f.api.select('name'); assert.equal(f.api.active(), 'name');
});

test('Admin details UI: pending and review states remain visible when the admin area is closed', () => {
  const f = fixture(); f.api.init(); f.api.open(row);
  f.api.update({ extensionState: { operation: { status: 'pending' } },
    revocationStatus: 'needs_review', revocationOperationType: 'delete_guest' });
  assert.match(f.status.textContent, /Verlängerung: angefordert/);
  assert.match(f.status.textContent, /Löschung: Prüfung erforderlich/);
  assert.equal(f.tools.open, false);
});

test('Admin details UI: same-entry rendering preserves the active tab while a new entry resets it', () => {
  const f = fixture(); f.api.init(); f.api.open(row); f.api.select('delete'); f.tools.open = true;
  f.api.open({ ...row, hostGuestName: 'Updated' });
  assert.equal(f.api.active(), 'delete'); assert.equal(f.tools.open, true);
  f.api.open({ ...row, historyId: 'token-70', tokenId: 70 });
  assert.equal(f.api.active(), 'name'); assert.equal(f.tools.open, false);
});

test('Admin details UI: SMS metadata renders outside the action tabs without exposing a code', () => {
  const f = fixture(); f.api.init();
  f.api.open({ ...row, historyId: 'reg-8', method: 'sms', tokenId: null, smsChallenge: {
    challengeId: 'fixture-challenge', deviceId: 2, status: 'pending', dispatchStatus: 'accepted',
    expiresAt: '2026-10-23T12:00:00Z', attemptsRemaining: 3, purpose: 'additional_device', code: 'PRIVATE_CODE_FIXTURE'
  } });
  assert.equal(f.sms.hidden, false); assert.equal(f.tools.contains(f.sms), false);
  assert.match(f.sms.textContent, /fixture-challenge/); assert.match(f.sms.textContent, /Zusätzliches Gerät/);
  assert.equal(f.sms.textContent.includes('PRIVATE_CODE_FIXTURE'), false);
  assert.equal(f.document.querySelector('[data-detail-field="email"]').textContent, row.email);
});

const historyRenderer = segment('function formatDate(', 'function guestMessage(') +
  segment('function historyCardData(', 'function renderHistory(items)');
class HistoryElementDouble extends ElementDouble {
  constructor(tag) {
    super(); this.tagName = tag.toUpperCase();
    this.classList.toggle = (name, enabled) => {
      const classes = new Set(this.className.split(/\s+/).filter(Boolean));
      if (enabled) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(' '); return !!enabled;
    };
    Object.defineProperty(this, 'innerHTML', { set() { throw new Error('History rendering must use text, not HTML'); } });
  }
}
function historyFixture() {
  const calls = [], document = { createElement: tag => new HistoryElementDouble(tag) };
  const history = { replaceState: (...args) => calls.push(['replace', ...args]), pushState: (...args) => calls.push(['push', ...args]) };
  const window = { scrollY: 123, scrollTo: (...args) => calls.push(['scroll', ...args]) };
  const factory = new Function('document', 'history', 'window', 'renderHistoryDetail', 'fetch', historyRenderer +
    ';return {data:historyCardData,card:createHistoryItem,formatDate};');
  const api = factory(document, history, window, value => calls.push(['open', value]), () => { throw new Error('Unexpected API call'); });
  return { api, calls };
}
const historyNodes = node => [node, ...node.children.flatMap(historyNodes)];
const historyClass = (node, name) => historyNodes(node).filter(item => item.className.split(/\s+/).includes(name));
const historyNow = Date.now();
const historyIso = offset => new Date(historyNow + offset).toISOString();
const historyRow = { ...row, tokenCreatedAt: historyIso(-3600000), accessExpiresAt: historyIso(7200000),
  tokenExpiresAt: historyIso(900000), phone: '+41000000000' };
for (const method of ['email', 'qr', 'sms']) for (const accessType of ['day', 'holiday']) {
  test('Admin history cards: uniform layout for ' + method + '/' + accessType, () => {
    const f = historyFixture(), input = { ...historyRow, method, accessType }, card = f.api.card(input);
    assert.deepEqual(card.children.map(node => node.className), ['history-card-header', 'history-card-category', 'history-card-lines', 'history-card-footer']);
    assert.equal(historyClass(card, 'history-card-title')[0].textContent, input.fullName);
    assert.deepEqual(historyClass(card, 'history-card-chip').map(node => node.textContent), [accessType === 'day' ? 'Tagesgast' : 'Feriengast', { email: 'E-Mail', qr: 'QR-Code', sms: 'SMS' }[method]]);
    assert.equal(historyClass(card, 'history-card-expiry')[0].children[1].tagName, 'TIME');
    assert.equal(historyClass(card, 'history-card-expiry')[0].children[1].dateTime, input.accessExpiresAt);
    assert.equal(card.type, 'button'); assert.equal(f.calls.length, 0);
  });
}
test('Admin history cards: names, contacts and references are retained with predictable fallbacks', () => {
  const { api } = historyFixture(), named = api.data({ ...historyRow, hostGuestName: ' Mama ', fullName: 'Maria' }, historyNow);
  assert.equal(named.title, 'Maria');
  for (const value of [historyRow.email, historyRow.phone, historyRow.claimedClientMac]) assert.ok(named.contacts.some(entry => entry[1] === value));
  for (const value of ['Reg. #7', 'QR #69', 'Pairing #3']) assert.ok(named.references.includes(value));
  assert.equal(api.data({ ...historyRow, hostGuestName: ' ' }, historyNow).title, historyRow.fullName);
  assert.equal(api.data({ ...historyRow, hostGuestName: null, fullName: null }, historyNow).title, 'Gast #7');
  assert.equal(api.data({ ...historyRow, hostGuestName: null, fullName: null, registrationId: null }, historyNow).title, 'QR-Zugang #69');
  assert.equal(api.data({}, historyNow).title, 'Gastzugang');
  assert.equal(api.data({ ...historyRow, fullName: null, hostGuestName: 'Old name' }, historyNow).title, 'Gast #7');
  assert.equal(api.data({ ...historyRow, registrationId: null, hostGuestName: 'Papa' }, historyNow).title, 'Papa');
});
test('Admin history cards: active access uses the WLAN deadline, not the code deadline', () => {
  const { api } = historyFixture(), result = api.data(historyRow, historyNow);
  assert.equal(result.deadlineLabel, 'Gültig bis'); assert.equal(result.deadlineIso, historyRow.accessExpiresAt);
  assert.equal(result.note, 'Noch ca. 2 Std.');
  const past = { ...historyRow, accessExpiresAt: historyIso(-1) }, before = JSON.stringify(past);
  const expired = api.data(past, historyNow);
  assert.equal(expired.status, 'expired'); assert.equal(expired.deadlineLabel, 'Abgelaufen am');
  assert.equal(expired.note, ''); assert.equal(JSON.stringify(past), before);
});
test('Admin history cards: pending QR, pairing, email and SMS use their own confirmation deadlines', () => {
  const { api } = historyFixture();
  for (const method of ['email', 'sms']) {
    const result = api.data({ ...historyRow, method, tokenStatus: 'pending', smsChallenge: method === 'sms' ? { expiresAt: historyIso(300000) } : null }, historyNow);
    assert.equal(result.deadlineLabel, 'Bestätigung gültig bis');
    assert.equal(result.deadlineIso, method === 'sms' ? historyIso(300000) : historyRow.tokenExpiresAt);
    assert.equal(result.note, '');
  }
  assert.equal(api.data({ ...historyRow, tokenStatus: 'available' }, historyNow).deadlineLabel, 'QR-Code einlösbar bis');
  const pairing = api.data({ ...historyRow, tokenStatus: 'reserved', pairingExpiresAt: historyIso(120000) }, historyNow);
  assert.equal(pairing.deadlineLabel, 'Pairing-Code gültig bis'); assert.equal(pairing.deadlineIso, historyIso(120000));
});
test('Admin history cards: revoked, failed, replaced, verified and redeemed entries never imply active access', () => {
  const { api } = historyFixture();
  for (const tokenStatus of ['revoked', 'cancelled', 'failed', 'replaced', 'verified', 'consumed']) {
    const result = api.data({ ...historyRow, tokenStatus }, historyNow);
    assert.notEqual(result.deadlineLabel, 'Gültig bis'); assert.equal(result.note, '');
    if (tokenStatus === 'verified') { assert.equal(result.deadlineIso, null); assert.match(result.deadlineValue, /noch nicht aktiviert/); }
  }
  assert.equal(api.data({ ...historyRow, tokenStatus: 'revoked' }, historyNow).deadlineLabel, 'Bisheriges Ablaufdatum');
});
test('Admin history cards: missing or invalid dates never fall back to misleading access dates', () => {
  const { api } = historyFixture();
  const active = api.data({ ...historyRow, accessExpiresAt: 'invalid' }, historyNow);
  assert.equal(active.deadlineIso, null); assert.equal(active.deadlineValue, 'Enddatum nicht verfügbar');
  const pending = api.data({ ...historyRow, tokenStatus: 'pending', tokenExpiresAt: null, tokenCreatedAt: 'invalid' }, historyNow);
  assert.equal(pending.deadlineIso, null); assert.equal(pending.created, 'Erstellzeit unbekannt');
  assert.equal(JSON.stringify(pending).includes('Invalid Date'), false);
});
test('Admin history cards: guest values render as literal text and clicking only opens the existing details', () => {
  const f = historyFixture(), input = { ...historyRow, fullName: '<img src=x onerror=alert(1)>', hostGuestName: 'Old name', email: '<b>literal</b>' };
  const card = f.api.card(input);
  assert.equal(historyClass(card, 'history-card-title')[0].textContent, input.fullName);
  assert.ok(card.textContent.includes(input.email)); assert.equal(f.calls.length, 0);
  card.emit('click');
  assert.deepEqual(f.calls.map(call => call[0]), ['replace', 'push', 'open', 'scroll']);
  assert.equal(f.calls[2][1], input); assert.deepEqual(f.calls[3], ['scroll', 0, 0]);
});

test('Admin details UI: compact button and mobile tab style declarations are retained', () => {
  const styles = readFileSync(new URL('../prod/src/admin.css', import.meta.url), 'utf8');
  assert.match(styles, /\.detail-back\s*\{[^}]*width:\s*auto/);
  assert.match(styles, /\.detail-back::before\s*\{[^}]*←/);
  assert.match(styles, /\.name-editor-actions\s*\{\s*display:\s*flex/);
  assert.match(styles, /min-height:\s*44px/);
  assert.match(styles, /\.admin-tool-tabs\s*\{[^}]*repeat\(2,/);
  assert.match(styles, /@media \(min-width: 720px\)\s*\{\s*\.admin-tool-tabs\s*\{[^}]*repeat\(4,/);
});
