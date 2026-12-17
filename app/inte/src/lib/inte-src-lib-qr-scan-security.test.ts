import * as i18n from "../../../prod/src/lib/prod-src-lib-i18n.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import Fastify, { type FastifyInstance } from 'fastify';
import { derivePairingCode, hashPairingCode, qrPairingAlphabet } from '../../../prod/src/lib/prod-src-lib-qr-access.js';

const origin = 'https://portal.test.invalid';
const verifyOrigin = 'https://verify.test.invalid';
const longToken = 'A'.repeat(43);
const scanUrl = '/qr/' + longToken;
const reserveUrl = scanUrl + '/reserve';
const privateMarker = 'PRIVATE_QR_RESERVATION_CANARY';
const fixtureSsid = 'Fixture <&" WiFi';
const readSource = (path: string) => readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8');
const scanSource = readSource('prod/src/routes/prod-src-routes-qr-scan.ts');
const serverSource = readSource('prod/src/prod-src-server.ts');
const javascript = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function cacheProtected(reply: { headers: Record<string, unknown> }): void {
  assert.match(String(reply.headers['cache-control'] ?? ''), /no-store/);
  assert.equal(reply.headers.pragma, 'no-cache'); assert.equal(reply.headers.expires, '0');
}
function pageProtected(reply: { headers: Record<string, unknown>; body: string }): void {
  cacheProtected(reply);
  // Origin-only referrers omit the QR token path and query while preserving
  // the Origin header required by the same-origin HTML form POST.
  // no-referrer can turn that Origin into null and break legitimate reservations.
  assert.equal(reply.headers['referrer-policy'], 'strict-origin');
  if (reply.body) {
    assert.match(reply.body, /<meta\s+name="referrer"\s+content="strict-origin"\s*>/);
    assert.doesNotMatch(reply.body, /<meta\s+name="referrer"\s+content="(?:unsafe-url|origin-when-cross-origin|strict-origin-when-cross-origin)"/);
  }
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  const csp = String(reply.headers['content-security-policy'] ?? '');
  for (const directive of ["default-src 'none'", "form-action 'self'", "frame-ancestors 'none'"]) assert.ok(csp.includes(directive), directive);
}
type State = { calls: number; lastToken: string | undefined; mode: 'ok' | 'unavailable' | 'unexpected' };
async function withScan(run: (app: FastifyInstance, s: State) => Promise<void>, qrEnabled = true): Promise<void> {
  const s: State = { calls: 0, lastToken: undefined, mode: 'ok' };
  class Unavailable extends Error {}
  const modules: Record<string, unknown> = {
    '../prod-src-config.js': { config: { guestWifiSsid: fixtureSsid, publicBaseUrl: origin, verifyPublicBaseUrl: verifyOrigin, qr: { enabled: qrEnabled, pairingTtlMinutes: 2 } } },
    '../lib/prod-src-lib-qr-token-service.js': { QrTokenUnavailableError: Unavailable, async reserveQrAccessToken(value: string) {
      s.calls++; s.lastToken = value;
      if (s.mode === 'unavailable') throw new Unavailable();
      if (s.mode === 'unexpected') throw new Error(privateMarker);
      return { qrAccessTokenId: 11, pairingSessionId: 22, accessType: 'day', accessDurationHours: 24, pairingCode: 'NEX7', expiresAt: new Date(Date.now() + 120000) };
    } }
  };
  const exports: Record<string, any> = {};
  new Script(javascript(scanSource), { filename: 'production-qr-scan.js' }).runInNewContext({ exports, module: { exports }, URL, Date, require: (name: string) => {
    if (/prod-src-lib-i18n\.js$/.test(name)) return i18n; assert.ok(Object.hasOwn(modules, name), 'Unexpected production dependency blocked: ' + name); return modules[name];
  } }, { timeout: 1000 });
  assert.equal(typeof exports.qrScanRoutes, 'function');
  const app = Fastify({ logger: false, trustProxy: false });
  try {
    const tree = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.ES2022, true);
    const hooks = tree.statements.filter(node => node.getText(tree).startsWith('app.addHook("onSend"'));
    assert.equal(hooks.length, 1, 'Production No-Store boundary changed');
    new Script(javascript(hooks[0]!.getText(tree))).runInNewContext({ app });
    await exports.qrScanRoutes(app);
    await run(app, s);
  } finally { await app.close(); }
}
test('QR scan: QR_ENABLED=false answers 503 for page and reserve without touching the token service', async () => {
  await withScan(async (app, s) => {
    const page = await app.inject({ method: 'GET', url: reserveUrl.replace(/\/reserve$/, '') });
    assert.equal(page.statusCode, 503);
    assert.match(page.body, /QR/);
    const reserved = await post(app);
    assert.equal(reserved.statusCode, 503);
    assert.equal(s.calls, 0);
  }, false);
});
function post(app: FastifyInstance, from = verifyOrigin, mediaType = 'text/plain') {
  return app.inject({ method: 'POST', url: reserveUrl, remoteAddress: '203.0.113.20', headers: { host: new URL(from).host, origin: from, 'sec-fetch-site': 'same-origin', 'content-type': mediaType }, payload: mediaType === 'application/json' ? '{}' : '' });
}

for (const method of ['GET', 'HEAD'] as const) {
  test('QR scan: ' + method + ' does not reserve or consume, including repeated requests', async () => {
    await withScan(async (app, s) => {
      for (let i = 0; i < 3; i++) {
        const reply = await app.inject({ method, url: scanUrl, remoteAddress: '203.0.113.20' });
        assert.equal(reply.statusCode, 200, reply.body); pageProtected(reply);
        if (method === 'HEAD') assert.equal(reply.body, '');
        else { assert.ok(reply.body.includes('method="post"')); assert.ok(reply.body.includes(reserveUrl)); assert.equal(reply.body.includes('NEX7'), false); }
      }
      assert.equal(s.calls, 0); assert.equal(s.lastToken, undefined);
    });
  });
}
test('QR scan: malformed tokens never reach the reservation service or inject HTML', async () => {
  await withScan(async (app, s) => {
    for (const url of ['/qr/short', '/qr/' + longToken + 'A', '/qr/%3Cscript%3E']) {
      const reply = await app.inject({ method: 'GET', url });
      assert.equal(reply.statusCode, 404); pageProtected(reply);
      assert.equal(reply.body.includes('<script>'), false); assert.equal(reply.body.includes(fixtureSsid), false);
    }
    assert.equal(s.calls, 0);
  });
});
test('QR scan: explicit same-origin POST works outside WLAN on either configured scan host', async () => {
  for (const from of [origin, verifyOrigin]) for (const mediaType of ['text/plain', 'application/json']) {
    await withScan(async (app, s) => {
      const reply = await post(app, from, mediaType);
      assert.equal(reply.statusCode, 200, reply.body); pageProtected(reply);
      assert.equal(s.calls, 1); assert.equal(s.lastToken, longToken);
      assert.ok(reply.body.includes('NEX7')); assert.ok(reply.body.includes('Scan-Gerät'));
      assert.equal(reply.body.includes(fixtureSsid), false);
    });
  }
});
test('QR scan: missing, foreign, null, combined and cross-site origins cannot reserve', async () => {
  for (const scenario of ['missing', 'foreign', 'null', 'combined', 'cross-site']) await withScan(async (app, s) => {
    const headers: Record<string, string> = { origin: verifyOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' };
    if (scenario === 'missing') delete headers.origin;
    if (scenario === 'foreign') headers.origin = 'https://foreign.test.invalid';
    if (scenario === 'null') headers.origin = 'null';
    if (scenario === 'combined') headers.origin = verifyOrigin + ', ' + verifyOrigin;
    if (scenario === 'cross-site') headers['sec-fetch-site'] = 'cross-site';
    const reply = await app.inject({ method: 'POST', url: reserveUrl, headers, payload: '' });
    assert.equal(reply.statusCode, 403, reply.body); pageProtected(reply); assert.equal(s.calls, 0);
  });
});
test('QR scan: unsupported form bodies and malformed JSON stop before reservation', async () => {
  for (const mediaType of ['application/octet-stream', 'application/x-www-form-urlencoded', 'application/json']) await withScan(async (app, s) => {
    const reply = await app.inject({ method: 'POST', url: reserveUrl, headers: { origin: verifyOrigin, 'content-type': mediaType }, payload: '{' });
    assert.equal(reply.statusCode, mediaType === 'application/json' ? 400 : 415, reply.body);
    cacheProtected(reply); assert.equal(s.calls, 0);
  });
});
for (const mode of ['unavailable', 'unexpected'] as const) {
  test('QR scan: safe reservation error response: ' + mode, async () => {
    await withScan(async (app, s) => {
      s.mode = mode; const reply = await post(app);
      assert.equal(reply.statusCode, mode === 'unavailable' ? 410 : 500, reply.body); pageProtected(reply);
      assert.equal(s.calls, 1);
      for (const value of [privateMarker, longToken, 'NEX7', fixtureSsid]) assert.equal(reply.body.includes(value), false);
    });
  });
}

const key = 'a'.repeat(64);
const otherKey = 'b'.repeat(64);
test('QR HMAC: fixed independent vector, key binding and separation from legacy SHA-256', () => {
  assert.equal(hashPairingCode('NEX7', key), '8babd8cab3523250ba393fdbb2c945a302d43986d49751baf1b321213a05c6cf');
  assert.notEqual(hashPairingCode('NEX7', key), hashPairingCode('NEX7', otherKey));
  assert.notEqual(hashPairingCode('NEX7', key), hashPairingCode('NEX8', key));
  assert.notEqual(hashPairingCode('NEX7', key), createHash('sha256').update('NEX7').digest('hex'));
});
test('QR HMAC: malformed codes and keys fail closed without revealing the key', () => {
  for (const value of [null, 7, [], {}, '', ' ', 'A'.repeat(129)]) assert.throws(() => hashPairingCode(value as unknown as string, key));
  for (const bad of ['', 'bad-key', 'a'.repeat(63), 'g'.repeat(64)]) {
    assert.throws(() => hashPairingCode('NEX7', bad), (error: unknown) => {
      assert.ok(error instanceof Error); if (bad) assert.equal(error.message.includes(bad), false); return true;
    });
  }
});
test('QR derivation: independent vectors reproduce code length, alphabet and required digit', () => {
  for (const [length, attempt, expected] of [[4, 0, 'H99S'], [4, 1, 'K7QK'], [5, 0, 'NF2J2'], [6, 0, 'M56WE6'], [6, 15, '4RAWRU']] as const) {
    const result = derivePairingCode(longToken, length, attempt, key);
    assert.equal(result, expected); assert.equal(result.length, length); assert.match(result, /[2-9]/);
    assert.ok([...result].every(char => qrPairingAlphabet.includes(char)));
    assert.equal(derivePairingCode(longToken, length, attempt, key), result);
  }
});
test('QR derivation: token and key change the candidate sequence without requiring collision-free randomness', () => {
  const candidates = (value: string, secret: string) => Array.from({ length: 16 }, (_, attempt) => derivePairingCode(value, 4, attempt, secret));
  const original = candidates(longToken, key);
  assert.notDeepEqual(original, candidates('B'.repeat(43), key));
  assert.notDeepEqual(original, candidates(longToken, otherKey));
});
test('QR derivation: bounded length, candidate index and token format are enforced', () => {
  for (const length of [0, 3, 7, 1.5, NaN, Infinity]) assert.throws(() => derivePairingCode(longToken, length, 0, key));
  for (const attempt of [-1, 16, 1.5, NaN, Infinity]) assert.throws(() => derivePairingCode(longToken, 4, attempt, key));
  for (const value of ['', 'A'.repeat(42), 'A'.repeat(44), '<'.repeat(43)]) assert.throws(() => derivePairingCode(value, 4, 0, key));
  assert.throws(() => derivePairingCode(longToken, 4, 0, 'invalid-key'));
});
