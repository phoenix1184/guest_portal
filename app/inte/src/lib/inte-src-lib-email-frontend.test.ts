import { messagesWithPrefix } from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
const frontendMessages = messagesWithPrefix("de", "ui.");

const source = readFileSync(new URL('../../../../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../../../public/index.html', import.meta.url), 'utf8');
const script = new Script(source, { filename: 'public/app.js' });
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
function response(status: number, data: any, retry = '') {
  return { ok: status >= 200 && status < 300, status,
    headers: { get: (name: string) => name.toLowerCase() === 'retry-after' ? retry : null },
    json: async () => data, text: async () => JSON.stringify(data) };
}
async function portal(handler: (url: string, body: any, signal?: AbortSignal) => Promise<any>,
  stateHandler: (url: string, signal?: AbortSignal) => Promise<any> = async () => response(200, { status: 'none' })) {
  let now = Date.now(), timerId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const storage = new Map<string, string>(), entries: any[] = [];
  const calls: Array<{ url: string; body: any }> = [];
  class Element {
    value = ''; textContent = ''; hidden = false; disabled = false; style: any = {};
    tabIndex = 0; maxLength = 0; pattern = ''; listeners = new Map<string, any[]>();
    setAttribute(name: string, value: string) { (this as any)[name] = value; }
    addEventListener(name: string, fn: any) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
    focus() {} blur() {} checkValidity() { return true; } reset() {}
    querySelector(_selector: string): any { return this === elements.get('otp-form') ? emailSubmit : send; }
  }
  const elements = new Map<string, Element>();
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element(); element.hidden = /\bhidden\b/.test(match[0]);
    element.disabled = /\bdisabled\b/.test(match[0]); elements.set(match[1]!, element);
  }
  const send = new Element(), emailSubmit = new Element();
  const el = (id: string) => { const element = elements.get(id); assert.ok(element, id); return element; };
  el('accessType').value = 'standard'; el('email').value = 'recipient@example.invalid';
  const history = { scrollRestoration: 'auto', replaceState: (entry: any) => entries.push(entry), pushState: (entry: any) => entries.push(entry) };
  const window: any = { GUEST_PORTAL_CONFIG: { language: 'de', messages: frontendMessages, guestWifiSsid: 'fixture-wifi', smsEnabled: false, emailCodeLength: 6 },
    location: { search: '?mac=02%3A00%3A00%3A00%3A00%3A01' }, scrollTo() {}, addEventListener() {},
    setTimeout: (fn: () => void, delay: number) => { const id = ++timerId; timers.set(id, { at: now + delay, fn }); return id; },
    clearTimeout: (id: number) => timers.delete(id) };
  const context = createContext({ window, history,
    document: { activeElement: null, getElementById: (id: string) => elements.get(id) ?? null, addEventListener() {} },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    HTMLInputElement: Element, HTMLSelectElement: Element, HTMLTextAreaElement: Element, HTMLButtonElement: Element,
    URLSearchParams, AbortController, Date: class extends Date { static override now() { return now; } }, requestAnimationFrame: (fn: () => void) => fn(),
    fetch: async (url: string, options: any = {}) => {
      const body = options.body ? JSON.parse(options.body) : null; calls.push({ url, body });
      if (url.startsWith('/portal-state?')) { assert.equal(options.method ?? 'GET', 'GET'); assert.equal(body, null); return stateHandler(url, options.signal); }
      assert.equal(options.method, 'POST'); assert.equal(options.headers?.['Content-Type'], 'application/json');
      if (url === '/portal-resume') { assert.equal(body.clientMac, '02:00:00:00:00:01'); assert.equal(options.cache, 'no-store'); return stateHandler(url, options.signal); }
      assert.ok(['/register', '/verify-email-otp'].includes(url), 'Unexpected request: ' + url);
      return handler(url, body, options.signal);
    } });
  script.runInContext(context, { timeout: 1000 }); await flush();
  const fire = async (id: string, name: string) => { for (const fn of el(id).listeners.get(name) ?? []) fn({ preventDefault() {} }); await flush(); };
  const advance = async (ms: number) => {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].fn(); await flush();
    }
    now = end; await flush();
  };
  return { el, emailSubmit, calls, storage, entries, fire, advance };
}
const issued = (delivery?: string, message?: string) => response(delivery === 'uncertain' ? 202 : 201, {
  status: 'ok', registrationId: 11, deviceId: 12, requestType: 'initial', delivery, message,
  otpExpiresAt: new Date(Date.now() + 600000).toISOString()
});
async function emailPortal(verify: (signal?: AbortSignal) => Promise<any>,
  resume: (signal?: AbortSignal) => Promise<any> = async () => response(200, { status: 'verified' })) {
  const p = await portal(async (url, _body, signal) => url === '/register' ? issued('accepted') : verify(signal),
    async (url, signal) => url === '/portal-resume' ? resume(signal) : response(200, { status: 'none' }));
  await p.fire('registration-form', 'submit'); assert.equal(p.el('step-2').hidden, false);
  p.el('otpCode').value = 'AB23CD'; return p;
}
const emailActivationFailure = async () => response(502, { status: 'error', reason: 'activation_failed', registrationStatus: 'verified', retryable: true });

for (const mode of ['state_http','state_network','resume_http']) {
  test('Initial portal resume failure stays visible without registration or automatic retry / ' + mode, async () => {
    const p = await portal(async () => { assert.fail('Must not submit registration or verification'); }, async url => {
      if (mode === 'state_network') throw new Error('Fixture connection unavailable');
      if (url.startsWith('/portal-state?') && mode === 'resume_http') return response(200, { status: 'verified' });
      return response(503, { status: 'error', message: 'Fixture existing access could not be checked' });
    });
    assert.match(p.el('status-pill').textContent, /keine Aufforderung zur Neuregistrierung/); assert.notEqual(p.el('status-pill').textContent, 'Bereit');
    assert.equal((p.el('status-pill') as any)['data-status'], 'error'); assert.equal(p.el('step-3').hidden, true);
    assert.equal(p.el('status-pill').style.background, undefined);
    assert.equal(p.el('status-pill').style.color, undefined);
    assert.equal(p.calls.filter(call => ['/register','verify-email-otp','/verify-email-otp'].includes(call.url)).length, 0);
    const count = p.calls.length; await p.advance(65000); assert.equal(p.calls.length, count);
  });
}

test('Initial imported access resumes with an unknown original start without registration or OTP', async () => {
  const p = await portal(async () => { assert.fail('Must not submit registration or verification'); }, async url => {
    if (url.startsWith('/portal-state?')) return response(200, { status: 'verified', registrationId: 11, deviceId: 12 });
    return response(200, { status: 'verified', registrationId: 11, deviceId: 12, connection: { status: 'ok', profile: 'day', startsAt: null, endsAt: new Date(Date.now() + 60000).toISOString() } });
  });
  assert.equal(p.el('step-3').hidden, false); assert.equal(p.el('status-pill').textContent, 'WLAN-Zugang aktiv');
  assert.equal(p.calls.length, 2); assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 1);
});

test('Email recovery: explicit activation retry never replays OTP or requests another email', async () => {
  const p = await emailPortal(emailActivationFailure); await p.fire('otp-form', 'submit');
  assert.equal(p.el('otpCode').value, ''); assert.equal(p.el('otpCode').disabled, true);
  await p.advance(5001); assert.match(p.emailSubmit.textContent, /WLAN-Aktivierung erneut versuchen/);
  await p.fire('otp-form', 'submit');
  assert.deepEqual(p.calls.filter(c => !c.url.startsWith('/portal-state?')).map(c => c.url), ['/register', '/verify-email-otp', '/portal-resume']);
  assert.deepEqual(Object.keys(p.calls.find(c => c.url === '/portal-resume')!.body), ['clientMac']);
  assert.equal(p.el('step-3').hidden, false); assert.equal(p.storage.size, 0); assert.ok(!JSON.stringify(p.entries).includes('AB23CD'));
});
test('Email recovery: concurrent clicks and Retry-After cannot cause automatic retries', async () => {
  let complete!: (value: any) => void;
  const p = await emailPortal(async () => new Promise(resolve => { complete = resolve; }));
  await p.fire('otp-form', 'submit'); assert.equal(p.emailSubmit.disabled, true); await p.fire('otp-form', 'submit');
  assert.equal(p.calls.filter(c => c.url === '/verify-email-otp').length, 1);
  complete(response(429, { status: 'error', reason: 'rate_limited' }, '120')); await flush();
  p.el('otpCode').value = 'AB23CD'; await p.advance(119000); await p.fire('otp-form', 'submit');
  assert.equal(p.emailSubmit.disabled, true); assert.equal(p.calls.filter(c => c.url === '/verify-email-otp').length, 1);
  await p.advance(1001); assert.equal(p.emailSubmit.disabled, false); assert.equal(p.calls.filter(c => c.url === '/verify-email-otp').length, 1);
});
test('Email recovery: timeout releases controls and offers only explicit activation checking', async () => {
  const p = await emailPortal(async signal => new Promise((_resolve, reject) => {
    assert.ok(signal); signal.addEventListener('abort', () => reject(new Error('Fixture timeout')), { once: true });
  }));
  await p.fire('otp-form', 'submit'); await p.advance(30001);
  assert.equal(p.el('step-3').hidden, true); assert.equal(p.emailSubmit.disabled, true);
  await p.advance(5001); assert.equal(p.emailSubmit.disabled, false); assert.equal(p.calls.filter(c => c.url === '/portal-resume').length, 0);
  await p.fire('otp-form', 'submit');
  for (const url of ['/verify-email-otp', '/register', '/portal-resume']) assert.equal(p.calls.filter(c => c.url === url).length, 1);
});
test('Email recovery: absent or expired confirmation returns to registration without sending', async () => {
  for (const status of ['none', 'expired']) {
    const p = await emailPortal(emailActivationFailure, async () => response(200, { status }));
    await p.fire('otp-form', 'submit'); await p.advance(5001); await p.fire('otp-form', 'submit');
    assert.equal(p.el('step-1').hidden, false); assert.equal(p.el('step-3').hidden, true);
    for (const url of ['/register', '/verify-email-otp']) assert.equal(p.calls.filter(c => c.url === url).length, 1);
  }
});
test('Email recovery: late activation success cannot overwrite reset or method switch', async () => {
  for (const target of ['restart-button', 'tab-qr']) {
    let complete!: (value: any) => void;
    const p = await emailPortal(emailActivationFailure, async () => new Promise(resolve => { complete = resolve; }));
    await p.fire('otp-form', 'submit'); await p.advance(5001); await p.fire('otp-form', 'submit'); await p.fire(target, 'click');
    complete(response(200, { status: 'verified' })); await flush();
    assert.equal(p.el('step-3').hidden, true); assert.equal(p.calls.filter(c => c.url === '/register').length, 1);
    if (target === 'restart-button') assert.equal(p.el('step-1').hidden, false);
  }
});
test('Email recovery: rejected OTP never offers activation retry', async () => {
  const p = await emailPortal(async () => response(400, { status: 'error', reason: 'verification_rejected' }));
  await p.fire('otp-form', 'submit'); await p.advance(5001);
  assert.equal(p.el('otpCode').disabled, false); assert.equal(p.emailSubmit.textContent, 'Code bestätigen');
  assert.equal(p.el('step-3').hidden, true); assert.equal(p.calls.filter(c => c.url === '/portal-resume').length, 0);
});
test('Email recovery: HTTP 200 without explicit success cannot report active WLAN', async () => {
  const p = await emailPortal(async () => response(200, {})); await p.fire('otp-form', 'submit');
  assert.equal(p.el('step-3').hidden, true); await p.advance(5001);
  assert.match(p.emailSubmit.textContent, /WLAN-Aktivierung erneut versuchen/); assert.equal(p.calls.filter(c => c.url === '/portal-resume').length, 0);
});
for (const delivery of ['accepted', 'uncertain', undefined]) {
  test(`Email dispatch browser: ${delivery ?? 'missing'} status permits code entry without automatic resend`, async () => {
    const p = await portal(async () => issued(delivery, 'Fixture dispatch message'));
    await p.fire('registration-form', 'submit');
    assert.equal(p.el('step-2').hidden, false); assert.equal(p.el('otpCode').disabled, false);
    assert.equal(p.el('status-pill').textContent, 'Fixture dispatch message');
    assert.equal((p.el('status-pill') as any)['data-status'], delivery === 'accepted' ? 'success' : 'normal');
    assert.equal(p.el('status-pill').style.background, undefined);
    assert.equal(p.el('status-pill').style.color, undefined);
    assert.equal(p.el('otp-email-message').textContent, 'E-Mail-Adresse für diese Bestätigung: recipient@example.invalid');
    await p.advance(65000); assert.equal(p.calls.filter(c => c.url === '/register').length, 1);
  });
}
test('Email dispatch browser: restored OTP shows neutral recipient without requesting email', async () => {
  const p = await portal(async () => { throw new Error('Unexpected dispatch'); }, async () => response(200, {
    status: 'otp_pending', registrationId: 11, deviceId: 12, requestType: 'initial', email: 'recipient@example.invalid',
    otpExpiresAt: new Date(Date.now() + 600000).toISOString()
  }));
  assert.equal(p.el('step-2').hidden, false);
  assert.equal(p.el('otp-email-message').textContent, 'E-Mail-Adresse für diese Bestätigung: recipient@example.invalid');
  assert.equal(p.calls.filter(c => c.url === '/register').length, 0);
});
