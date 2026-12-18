import { messagesWithPrefix } from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
const frontendMessages = messagesWithPrefix("de", "ui.");

const source = readFileSync(new URL('../../../../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../../../public/index.html', import.meta.url), 'utf8');
const script = new Script(source, { filename: 'public/app.js' });
const flush = async () => { for (let i=0; i<4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
function response(status: number, data: any, retry = '') {
  return { ok: status>=200 && status<300, status, headers: { get: (name: string) => name.toLowerCase()==='retry-after' ? retry : null },
    json: async () => data, text: async () => JSON.stringify(data) };
}
const issued = () => response(202, { challengeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', codeLength: 6,
  expiresAt: new Date(Date.now()+600000).toISOString(), delivery: 'accepted' });

async function portal(enabled: boolean | undefined, handler: (url: string, body: any, signal?: AbortSignal) => Promise<any> = async () => issued(),
  portalStateHandler: (url: string, signal?: AbortSignal) => Promise<any> = async () => response(200, { status: 'none' })) {
  let now = Date.now(), timerId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const windowEvents = new Map<string, any>();
  const storage = new Map<string, string>();
  const entries: any[] = [];
  const calls: Array<{ url: string; body: any }> = [];
  class Element {
    value = ''; textContent = ''; hidden = false; disabled = false; style: any = {};
    tabIndex = 0; maxLength = 0; pattern = ''; listeners = new Map<string, any[]>();
    setAttribute(name: string, value: string) { (this as any)[name] = value; }
    addEventListener(name: string, fn: any) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
    focus() {} blur() {} checkValidity() { return true; }
    reset() {} querySelector(_selector: string): any { return this === elements.get('otp-form') ? emailSubmit : send; }
  }
  const elements = new Map<string, Element>();
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[0]);
    element.disabled = /\bdisabled\b/.test(match[0]);
    elements.set(match[1]!, element);
  }
  const send = new Element();
  send.disabled = true;
  const emailSubmit = new Element();
  send.textContent = 'SMS-Code anfordern';
  const el = (id: string) => { const element = elements.get(id); assert.ok(element, id); return element; };
  el('smsAccessType').value = 'standard';
  el('accessType').value = 'standard';
  el('smsPhone').value = '0041 79 123 45 67';
  const history = { scrollRestoration: 'auto', replaceState: (entry: any) => { entries.push(entry); }, pushState: (entry: any) => { entries.push(entry); } };
  const window: any = { GUEST_PORTAL_CONFIG: { language: 'de', messages: frontendMessages, guestWifiSsid: 'fixture-wifi', smsEnabled: enabled, smsCodeLength: 6, smsResendCooldownSeconds: 60 },
    location: { search: '?mac=02%3A00%3A00%3A00%3A00%3A01' }, scrollTo() {},
    setTimeout: (fn: () => void, delay: number) => { const id=++timerId; timers.set(id, { at: now+delay, fn }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); }, addEventListener: (name: string, fn: any) => { windowEvents.set(name, fn); } };
  const context = createContext({ window, history, document: { activeElement: null, getElementById: (id: string) => elements.get(id) ?? null, addEventListener() {} },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } },
    HTMLInputElement: Element, HTMLSelectElement: Element, HTMLTextAreaElement: Element, HTMLButtonElement: Element,
    URLSearchParams, AbortController, Date: class extends Date { static override now() { return now; } },
    requestAnimationFrame: (fn: () => void) => fn(),
    fetch: async (url: string, options: any = {}) => {
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({ url, body });
      if (url.startsWith('/portal-state?')) {
        assert.equal(options.method ?? 'GET', 'GET');
        assert.equal(body, null);
        return portalStateHandler(url, options.signal);
      }
      if (url === '/portal-resume') {
        assert.equal(options.method, 'POST');
        assert.equal(options.headers?.['Content-Type'], 'application/json');
        assert.equal(body?.clientMac, new URLSearchParams(window.location.search).get('mac'));
        assert.equal(options.cache, 'no-store');
        return portalStateHandler(url, options.signal);
      }
      assert.ok(['/sms/register', '/sms/verify', '/register', '/verify-email-otp'].includes(url), 'Unexpected request blocked: '+url);
      return handler(url, body, options.signal);
    }
  });
  script.runInContext(context, { timeout: 1000 });
  await flush();
  const fire = async (id: string, name: string) => { for (const fn of el(id).listeners.get(name) ?? []) fn({ preventDefault() {} }); await flush(); };
  const advance = async (ms: number) => {
    const end=now+ms;
    while (true) {
      const next=[...timers].filter(([,timer]) => timer.at<=end).sort((a,b) => a[1].at-b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now=next[1].at; next[1].fn(); await flush();
    }
    now=end; await flush();
  };
  return { el, send, emailSubmit, calls, storage, entries, fire, advance, smsCalls: () => calls.filter(call => call.url.startsWith('/sms/')) };
}

async function activationFailurePortal(stateHandler?: Parameters<typeof portal>[2]) {
  const p = await portal(true, async url => url === '/sms/register' ? issued() : response(502, {
    reason: 'activation_failed', registrationId: 1, deviceId: 2, message: 'Fixture activation pending'
  }), stateHandler);
  await p.fire('sms-registration-form', 'submit');
  p.el('smsOtpCode').value = '482739';
  await p.fire('sms-otp-form', 'submit');
  return p;
}

test('SMS recovery: activation retry uses portal state and never resends or replays the OTP', async () => {
  let ready = false;
  const p = await activationFailurePortal(async () => response(200, { status: ready ? 'verified' : 'none' }));
  assert.equal(p.el('smsOtpCode').disabled, true);
  assert.equal(p.el('smsOtpCode').value, '');
  assert.equal(p.el('sms-otp-submit').disabled, false);
  assert.match(p.el('sms-otp-submit').textContent, /WLAN-Aktivierung erneut versuchen/);
  await p.advance(61000);
  assert.equal(p.el('sms-resend-button').disabled, true);
  assert.equal(p.send.disabled, true);
  await p.fire('sms-resend-button', 'click');
  await p.fire('sms-registration-form', 'submit');
  assert.equal(p.smsCalls().length, 2);
  ready = true;
  await p.fire('sms-otp-form', 'submit');
  assert.equal(p.calls.filter(call => call.url.startsWith('/portal-state?')).length, 1);
  assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 1);
  assert.equal(p.smsCalls().length, 2);
  assert.equal(p.el('step-3').hidden, false);
  assert.equal(p.el('sms-verification-panel').hidden, true);
  assert.equal(p.storage.size, 0);
  assert.ok(!JSON.stringify(p.entries).includes('482739'));
});

test('SMS recovery: concurrent clicks are blocked and failures enforce the retry cooldown', async () => {
  let ready = false;
  let complete!: (value: any) => void;
  const p = await activationFailurePortal(async () => ready
    ? new Promise(resolve => { complete = resolve; }) : response(200, { status: 'none' }));
  ready = true;
  await p.fire('sms-otp-form', 'submit');
  assert.equal(p.el('sms-otp-submit').disabled, true);
  await p.fire('sms-otp-form', 'submit');
  assert.equal(p.calls.filter(call => call.url.startsWith('/portal-state?')).length, 1);
  assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 1);
  complete(response(409, { status: 'activation_pending', message: 'Fixture retry later' }));
  await flush();
  assert.equal(p.el('step-3').hidden, true);
  assert.equal(p.el('sms-otp-submit').disabled, true);
  await p.fire('sms-otp-form', 'submit');
  assert.equal(p.calls.filter(call => call.url.startsWith('/portal-state?')).length, 1);
  assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 1);
  await p.advance(5001);
  assert.equal(p.el('sms-otp-submit').disabled, false);
  assert.equal(p.smsCalls().length, 2);
});

test('SMS recovery: timeout releases controls without automatic retry or SMS', async () => {
  let ready = false;
  const p = await activationFailurePortal(async (_url, signal) => {
    if (!ready) return response(200, { status: 'none' });
    assert.ok(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Fixture request aborted')), { once: true });
    });
  });
  ready = true;
  await p.fire('sms-otp-form', 'submit');
  await p.advance(30001);
  assert.equal(p.el('step-3').hidden, true);
  assert.equal(p.el('sms-otp-submit').disabled, true);
  await p.advance(5001);
  assert.equal(p.el('sms-otp-submit').disabled, false);
  assert.equal(p.calls.filter(call => call.url.startsWith('/portal-state?')).length, 1);
  assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 1);
  assert.equal(p.smsCalls().length, 2);
});

test('SMS recovery: missing or expired confirmation never reports success or requests a code automatically', async () => {
  for (const status of ['none', 'expired']) {
    let ready = false;
    const p = await activationFailurePortal(async () => response(200, { status: ready ? status : 'none' }));
    await p.advance(61000);
    ready = true;
    await p.fire('sms-otp-form', 'submit');
    assert.equal(p.el('step-3').hidden, true);
    assert.equal(p.el('sms-otp-submit').disabled, true);
    assert.equal(p.el('sms-resend-button').disabled, false);
    assert.equal(p.smsCalls().length, 2);
  }
});

test('SMS recovery: a late successful reply cannot overwrite a portal reset', async () => {
  let ready = false;
  let complete!: (value: any) => void;
  const p = await activationFailurePortal(async () => ready
    ? new Promise(resolve => { complete = resolve; }) : response(200, { status: 'none' }));
  ready = true;
  await p.fire('sms-otp-form', 'submit');
  await p.fire('restart-button', 'click');
  complete(response(200, { status: 'verified' }));
  await flush();
  assert.equal(p.el('step-1').hidden, false);
  assert.equal(p.el('step-3').hidden, true);
  assert.equal(p.smsCalls().length, 2);
});

test('SMS recovery: invalid, expired, locked or cancelled OTPs never offer activation retry', async () => {
  for (const reason of ['code_invalid', 'code_expired', 'code_locked', 'challenge_cancelled']) {
    const p = await portal(true, async url => url === '/sms/register' ? issued() : response(400, { reason }));
    await p.fire('sms-registration-form', 'submit');
    p.el('smsOtpCode').value = '482739';
    await p.fire('sms-otp-form', 'submit');
    assert.equal(p.el('sms-otp-submit').textContent, 'SMS-Code bestätigen');
    assert.equal(p.el('step-3').hidden, true);
    assert.equal(p.calls.filter(call => call.url.startsWith('/portal-state?')).length, 1);
    assert.equal(p.smsCalls().length, 2);
  }
});

test('SMS frontend: false or missing runtime flag shows Deaktiviert and blocks all SMS requests', async () => {
  for (const enabled of [false, undefined]) {
    const p=await portal(enabled);
    assert.equal(p.el('sms-availability').textContent, 'Deaktiviert');
    assert.equal(p.el('sms-availability').hidden, false);
    assert.equal(p.el('smsPhone').disabled, true);
    assert.equal(p.send.disabled, true);
    assert.equal(p.send.textContent, 'SMS-Code anfordern');
    await p.fire('sms-registration-form','submit');
    await p.fire('sms-resume-button','click');
    assert.equal(p.smsCalls().length,0);
  }
  assert.ok(!html.includes('Demnächst verfügbar'));
  assert.ok(!html.includes('SMS-Bestätigung wird vorbereitet'));
});

test('SMS frontend: enabled flag hides availability badge and enables registration only', async () => {
  const p=await portal(true);
  assert.equal(p.el('sms-availability').hidden,true);
  assert.equal(p.el('sms-availability').style.display,'none');
  assert.equal(p.el('smsPhone').disabled,false);
  assert.equal(p.send.disabled,false);
  assert.equal(p.el('smsOtpCode').disabled,true);
  assert.equal(p.smsCalls().length,0);
});

test('SMS frontend: registration normalizes phone, enforces cooldown, verifies code and clears sensitive state', async () => {
  const p=await portal(true, async url => url==='/sms/register' ? issued() : response(200,{ status:'ok', registrationId:1, deviceId:2, message:'Fixture access active' }));
  await p.fire('sms-registration-form','submit');
  assert.equal(p.smsCalls().length,1);
  assert.equal(p.smsCalls()[0]!.body.phone,'+41791234567');
  assert.equal(p.smsCalls()[0]!.body.clientMac,'02:00:00:00:00:01');
  assert.equal(p.el('sms-verification-panel').hidden,false);
  assert.equal(p.el('step-2').hidden,true);
  assert.equal(p.el('smsOtpCode').disabled,false);
  assert.equal(p.el('sms-resend-button').disabled,true);
  await p.fire('sms-resend-button','click');
  assert.equal(p.smsCalls().length,1);
  p.el('smsOtpCode').value=' 482739 ';
  await p.fire('sms-otp-form','submit');
  const sent=p.smsCalls()[1]!;
  assert.equal(sent.url,'/sms/verify');
  assert.equal(sent.body.code,'482739');
  assert.equal(sent.body.challengeId,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(p.el('step-3').hidden,false);
  assert.equal(p.el('sms-verification-panel').hidden,true);
  assert.equal(p.el('smsOtpCode').value,'');
  assert.equal(p.el('sms-destination-message').textContent,'');
  assert.equal(p.storage.size,0);
  assert.ok(!JSON.stringify(p.entries).includes('482739'));
  assert.ok(!JSON.stringify(p.entries).includes('+41791234567'));
});

test('SMS frontend: already received code verifies by phone without requesting a new SMS', async () => {
  const p=await portal(true, async () => response(200,{ status:'ok', registrationId:1, deviceId:2 }));
  await p.fire('sms-resume-button','click');
  assert.equal(p.smsCalls().length,0);
  p.el('smsOtpCode').value='482739';
  await p.fire('sms-otp-form','submit');
  assert.equal(p.smsCalls().length,1);
  assert.equal(p.smsCalls()[0]!.url,'/sms/verify');
  assert.equal(p.smsCalls()[0]!.body.phone,'+41791234567');
  assert.ok(!('challengeId' in p.smsCalls()[0]!.body));
});

test('SMS frontend: a pending SMS code found by MAC address opens code entry without a new SMS', async () => {
  const expiresAt = new Date(Date.now()+300000).toISOString();
  const p=await portal(true, async () => response(200,{ status:'ok', registrationId:1, deviceId:2 }),
    async () => response(200, { status:'sms_pending', challengeId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', codeLength:6, expiresAt, phoneHint:'+41 ••• 67' }));
  assert.equal(p.el('sms-verification-panel').hidden,false);
  assert.equal(p.smsCalls().length,0);
  assert.match(p.el('sms-destination-message').textContent,/\+41 ••• 67/);
  p.el('smsOtpCode').value='482739';
  await p.fire('sms-otp-form','submit');
  assert.equal(p.smsCalls().length,1);
  assert.equal(p.smsCalls()[0]!.url,'/sms/verify');
  assert.equal(p.smsCalls()[0]!.body.challengeId,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.ok(!('phone' in p.smsCalls()[0]!.body));
});

test('SMS frontend: resend after a restored code asks for the phone number instead of sending', async () => {
  const expiresAt = new Date(Date.now()+300000).toISOString();
  const p=await portal(true, async () => issued(),
    async () => response(200, { status:'sms_pending', challengeId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', codeLength:6, expiresAt, phoneHint:'+41 ••• 67' }));
  await p.fire('sms-resend-button','click');
  assert.equal(p.smsCalls().length,0);
  assert.equal(p.el('sms-verification-panel').hidden,true);
  assert.match(p.el('status-pill').textContent,/Mobilnummer erneut/);
});

test('SMS frontend: malformed sms_pending state is ignored', async () => {
  for (const state of [{ status:'sms_pending' }, { status:'sms_pending', challengeId:'x', codeLength:9, expiresAt:'never' }]) {
    const p=await portal(true, async () => issued(), async () => response(200, state));
    assert.equal(p.el('sms-verification-panel').hidden,true);
    assert.equal(p.smsCalls().length,0);
  }
});

test('SMS frontend: already received code with empty phone shows the hint next to the button', async () => {
  const p=await portal(true);
  p.el('smsPhone').value='';
  await p.fire('sms-resume-button','click');
  assert.equal(p.smsCalls().length,0);
  assert.equal(p.el('sms-resume-hint').hidden,false);
  assert.match(p.el('sms-resume-hint').textContent,/Telefonnummer/);
  assert.equal(p.el('sms-verification-panel').hidden,true);
  p.el('smsPhone').value='+41791234567';
  await p.fire('smsPhone','input');
  assert.equal(p.el('sms-resume-hint').hidden,true);
  await p.fire('sms-resume-button','click');
  assert.equal(p.el('sms-resume-hint').hidden,true);
  assert.equal(p.el('sms-verification-panel').hidden,false);
});

test('SMS frontend: HTTP 200 without explicit ok never reports active WLAN or triggers automatic requests', async () => {
  for (const data of [{}, null, [], 'ok', true, { status: null }, { status: true }, { status: 'error' }, { status: 'verified' }, { message: 'Fixture access active' }]) {
    const p = await portal(true, async url => url === '/sms/register' ? issued() : response(200, data));
    await p.fire('sms-registration-form', 'submit');
    p.el('smsOtpCode').value = '482739';
    await p.fire('sms-otp-form', 'submit');
    assert.equal(p.el('step-3').hidden, true);
    assert.equal(p.el('sms-verification-panel').hidden, false);
    assert.equal(p.el('smsOtpCode').value, '');
    assert.match(p.el('status-pill').textContent, /WLAN-Aktivierung ist noch nicht bestätigt/);
    assert.equal(p.smsCalls().length, 2);
    await p.advance(65000);
    assert.equal(p.smsCalls().length, 2);
    assert.equal(p.calls.filter(call => call.url === '/portal-resume').length, 0);
  }
});

test('SMS frontend: Retry-After extends the visible cooldown and causes no automatic retry', async () => {
  const p=await portal(true, async () => response(429,{ reason:'rate_limited', message:'Fixture rate limit' },'120'));
  await p.fire('sms-registration-form','submit');
  assert.match(p.send.textContent,/120 s/);
  await p.advance(61000);
  assert.equal(p.send.disabled,true);
  assert.equal(p.smsCalls().length,1);
  await p.advance(60000);
  assert.equal(p.send.disabled,false);
  assert.equal(p.smsCalls().length,1);
});

test('SMS frontend: uncertain dispatch permits code entry but never automatically resends', async () => {
  const p=await portal(true, async () => { throw new TypeError('Synthetic connection failure'); });
  await p.fire('sms-registration-form','submit');
  assert.equal(p.el('sms-verification-panel').hidden,false);
  assert.equal(p.el('smsOtpCode').disabled,false);
  assert.match(p.el('status-pill').textContent,/Versandstatus ist unklar/);
  await p.advance(65000);
  assert.equal(p.smsCalls().length,1);
});

test('SMS frontend: expired code blocks verification and explicit resend replaces the challenge', async () => {
  const p=await portal(true, async url => url==='/sms/register' ? issued() : response(410,{ reason:'code_expired', message:'Fixture code expired' }));
  await p.fire('sms-registration-form','submit');
  p.el('smsOtpCode').value='482739';
  await p.fire('sms-otp-form','submit');
  assert.equal(p.el('sms-otp-submit').disabled,true);
  assert.equal(p.el('step-3').hidden,true);
  await p.advance(61000);
  await p.fire('sms-resend-button','click');
  assert.equal(p.smsCalls().length,3);
  assert.equal(p.smsCalls()[2]!.url,'/sms/register');
  assert.equal(p.el('sms-otp-submit').disabled,false);
});

test('SMS frontend: editing phone returns to SMS registration without sending', async () => {
  const p=await portal(true);
  await p.fire('sms-registration-form','submit');
  await p.fire('sms-edit-phone-button','click');
  assert.equal(p.el('step-1').hidden,false);
  assert.equal(p.el('panel-sms').hidden,false);
  assert.equal(p.el('sms-verification-panel').hidden,true);
  assert.equal(p.smsCalls().length,1);
});

test('SMS frontend: waiting time after wrong codes blocks confirming, not sending a new SMS', async () => {
  const p=await portal(true, async url => url==='/sms/register' ? issued()
    : response(429,{ reason:'rate_limited', message:'Fixture too many attempts' },'120'));
  await p.fire('sms-registration-form','submit');
  p.el('smsOtpCode').value='482739';
  await p.fire('sms-otp-form','submit');
  assert.equal(p.smsCalls().filter(call => call.url==='/sms/verify').length,1);
  assert.equal(p.el('sms-otp-submit').disabled,true);
  assert.match(p.el('sms-otp-submit').textContent,/120 s/);
  await p.advance(61000);
  assert.equal(p.el('sms-resend-button').disabled,false,'the send cooldown must not carry the verify waiting time');
  assert.equal(p.el('sms-otp-submit').disabled,true);
  p.el('smsOtpCode').value='482739';
  await p.fire('sms-otp-form','submit');
  assert.equal(p.smsCalls().filter(call => call.url==='/sms/verify').length,1,'no request while the waiting time runs');
  await p.advance(60000);
  assert.equal(p.el('sms-otp-submit').disabled,false);
});
