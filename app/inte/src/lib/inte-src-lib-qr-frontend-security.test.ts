import { messagesWithPrefix } from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
const frontendMessages = messagesWithPrefix("de", "ui.");

const source = readFileSync(new URL('../../../../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../../../public/index.html', import.meta.url), 'utf8');
const script = new Script(source, { filename: 'public/app.js' });
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const targetMac = '02:00:00:00:00:21';
function reply(status: number, data: any, retryAfter = '') {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? retryAfter : null }, json: async () => data, text: async () => JSON.stringify(data) };
}
const active = () => reply(200, { status: 'ok', message: 'Fixture QR access active', registrationId: 11, deviceId: 22 });
type Handler = (body: any, signal?: AbortSignal) => Promise<ReturnType<typeof reply>>;
async function portal(length = 4, handler: Handler = async () => active(), hasMac = true) {
  let now = Date.now(), timerId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const storage = new Map<string, string>();
  const historyEntries: any[] = [];
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const buttons = new Map<string, Element>();
  class Element {
    value = ''; textContent = ''; hidden = false; disabled = false; style: Record<string, string> = {};
    tabIndex = 0; maxLength = 0; pattern = ''; listeners = new Map<string, any[]>();
    constructor(readonly id: string) {}
    setAttribute(name: string, value: string) { (this as any)[name] = value; }
    addEventListener(name: string, fn: any) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
    focus() {} blur() {} reset() {} checkValidity() { return true; }
    querySelector(_selector: string) { return buttons.get(this.id) ?? null; }
  }
  const elements = new Map<string, Element>();
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element(match[1]!);
    element.hidden = /\bhidden\b/.test(match[0]); element.disabled = /\bdisabled\b/.test(match[0]);
    elements.set(match[1]!, element);
  }
  buttons.set('qr-pairing-form', new Element('qr-submit'));
  buttons.set('sms-registration-form', new Element('sms-submit'));
  const el = (id: string) => { const value = elements.get(id); assert.ok(value, id); return value; };
  const history: any = { state: null, scrollRestoration: 'auto', replaceState(value: any) { history.state = value; historyEntries.push(value); }, pushState(value: any) { history.state = value; historyEntries.push(value); } };
  const window: any = {
    GUEST_PORTAL_CONFIG: { language: 'de', messages: frontendMessages, guestWifiSsid: 'FixtureGuest', qrCodeLength: length, smsEnabled: false, smsCodeLength: 6, smsResendCooldownSeconds: 60 },
    location: { search: hasMac ? '?mac=' + encodeURIComponent(targetMac) : '' }, scrollTo() {}, addEventListener() {},
    setTimeout(fn: () => void, delay: number) { const id = ++timerId; timers.set(id, { at: now + delay, fn }); return id; },
    clearTimeout(id: number) { timers.delete(id); }
  };
  const context = createContext({ window, history,
    document: { activeElement: null, getElementById: (id: string) => elements.get(id) ?? null, addEventListener() {} },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } },
    HTMLInputElement: Element, HTMLSelectElement: Element, HTMLTextAreaElement: Element, HTMLButtonElement: Element,
    URLSearchParams, AbortController, Date: class extends Date { static override now() { return now; } },
    requestAnimationFrame: (fn: () => void) => fn(),
    fetch: async (url: string, options: any = {}) => {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({ url, method: options.method ?? 'GET', body });
      if (url.startsWith('/portal-state?')) { assert.equal(options.method ?? 'GET', 'GET'); return reply(200, { status: 'none' }); }
      assert.equal(url, '/qr/pair', 'Unexpected request blocked');
      assert.equal(options.method, 'POST'); assert.equal(options.headers?.['Content-Type'], 'application/json');
      assert.equal(options.cache, 'no-store'); assert.equal(body.clientMac, targetMac);
      return handler(body, options.signal);
    }
  });
  script.runInContext(context, { timeout: 1000 }); await flush();
  const fire = async (id: string, name: string) => { for (const fn of el(id).listeners.get(name) ?? []) fn({ preventDefault() {} }); await flush(); };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break; timers.delete(next[0]); now = next[1].at; next[1].fn(); await flush();
    }
    now = end; await flush();
  };
  const qrCalls = () => calls.filter(call => call.url === '/qr/pair');
  const submit = async (code?: string) => { await fire('tab-qr', 'click'); if (code !== undefined) el('qrPairingCode').value = code; await fire('qr-pairing-form', 'submit'); };
  return { el, fire, advance, calls, qrCalls, submit, storage, historyEntries, button: buttons.get('qr-pairing-form')!, smsButton: buttons.get('sms-registration-form')! };
}

test('QR browser: configured lengths 4 through 6 reach only the QR target endpoint and clear sensitive state', async () => {
  for (const [length, code] of [[4, 'NEX7'], [5, 'AB23C'], [6, 'AB23CD']] as const) {
    const p = await portal(length);
    assert.equal(p.el('qrPairingCode').maxLength, length);
    assert.equal(p.el('qrPairingCode').pattern, `[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{${length}}`);
    await p.submit(' ' + code.toLowerCase() + ' ');
    assert.equal(p.qrCalls().length, 1); assert.equal(p.qrCalls()[0]!.body.pairingCode, code);
    assert.equal(p.el('step-3').hidden, false); assert.equal(p.el('qrPairingCode').value, '');
    assert.equal(p.storage.size, 0); assert.equal(JSON.stringify(p.historyEntries).includes(code), false);
    assert.equal(p.calls.some(call => call.url.startsWith('/sms/')), false); assert.equal(p.smsButton.disabled, true);
  }
});
test('QR browser: missing target MAC and wrong code lengths never send a QR request', async () => {
  const missing = await portal(4, async () => active(), false); await missing.submit('NEX7');
  assert.equal(missing.qrCalls().length, 0); assert.equal(missing.el('step-3').hidden, true);
  for (const code of ['ABC', 'AB23C', '']) { const p = await portal(4); await p.submit(code); assert.equal(p.qrCalls().length, 0); }
});
test('QR browser: concurrent clicks issue only one request and controls recover on success', async () => {
  let complete!: (value: ReturnType<typeof reply>) => void;
  const p = await portal(4, async () => new Promise(resolve => { complete = resolve; }));
  await p.submit('NEX7'); assert.equal(p.button.disabled, true); assert.equal(p.el('qrPairingCode').disabled, true);
  await p.fire('qr-pairing-form', 'submit'); assert.equal(p.qrCalls().length, 1);
  complete(active()); await flush();
  assert.equal(p.el('step-3').hidden, false); assert.equal(p.button.disabled, false);
});
for (const reason of ['qr_activation_pending', 'qr_completion_pending']) {
  test('QR browser: partial outcome requires explicit retry with the same code: ' + reason, async () => {
    let attempts = 0;
    const p = await portal(4, async () => ++attempts === 1 ? reply(reason === 'qr_activation_pending' ? 502 : 503, { status: 'activation_pending', reason, retryable: true, message: 'Fixture QR retry pending' }) : active());
    await p.submit('NEX7'); assert.equal(p.el('step-3').hidden, true); assert.equal(p.el('qrPairingCode').value, 'NEX7');
    assert.equal(p.button.disabled, true); await p.advance(5001);
    assert.equal(p.qrCalls().length, 1); assert.match(p.button.textContent, /erneut versuchen/);
    await p.submit(); assert.equal(p.qrCalls().length, 2); assert.equal(p.qrCalls()[1]!.body.pairingCode, 'NEX7');
    assert.equal(p.el('step-3').hidden, false); assert.equal(p.storage.size, 0);
    assert.equal(p.calls.some(call => call.url.startsWith('/sms/')), false);
  });
}
test('QR browser: Retry-After blocks manual clicks but never triggers an automatic retry', async () => {
  const p = await portal(4, async () => reply(429, { status: 'error', message: 'Fixture rate limit' }, '37'));
  await p.submit('NEX7'); assert.match(p.button.textContent, /37 s/);
  await p.advance(36000); await p.fire('qr-pairing-form', 'submit'); assert.equal(p.qrCalls().length, 1);
  await p.advance(2000); assert.equal(p.button.disabled, false); assert.equal(p.qrCalls().length, 1);
  await p.submit(); assert.equal(p.qrCalls().length, 2);
});
test('QR browser: timeout releases controls after cooldown without automatic requests', async () => {
  const p = await portal(4, async (_body, signal) => {
    assert.ok(signal); return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('Fixture timeout')), { once: true }); });
  });
  await p.submit('NEX7'); await p.advance(30001);
  assert.equal(p.el('step-3').hidden, true); assert.equal(p.button.disabled, true);
  await p.advance(5001); assert.equal(p.button.disabled, false);
  await p.advance(120000); assert.equal(p.qrCalls().length, 1); assert.equal(p.el('qrPairingCode').value, 'NEX7');
});
for (const action of ['reset', 'method-switch']) {
  test('QR browser: late success cannot overwrite ' + action, async () => {
    let complete!: (value: ReturnType<typeof reply>) => void;
    const p = await portal(4, async () => new Promise(resolve => { complete = resolve; }));
    await p.submit('NEX7');
    await p.fire(action === 'reset' ? 'restart-button' : 'tab-sms', 'click');
    complete(active()); await flush();
    assert.equal(p.el('step-1').hidden, false); assert.equal(p.el('step-3').hidden, true);
    assert.equal(p.el('qrPairingCode').value, ''); assert.equal(p.qrCalls().length, 1);
    assert.equal(p.storage.size, 0); assert.equal(JSON.stringify(p.historyEntries).includes('NEX7'), false);
    if (action === 'method-switch') assert.equal(p.el('panel-sms').hidden, false);
  });
}
test('QR browser: HTTP 200 without explicit ok status cannot report an active WLAN', async () => {
  const p = await portal(4, async () => reply(200, { status: 'activation_pending', message: 'Fixture not active' }));
  await p.submit('NEX7'); assert.equal(p.el('step-3').hidden, true); assert.equal(p.button.disabled, true);
  await p.advance(5001); assert.match(p.button.textContent, /erneut versuchen/); assert.equal(p.qrCalls().length, 1);
});
