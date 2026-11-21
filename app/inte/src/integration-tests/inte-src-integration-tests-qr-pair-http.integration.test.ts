import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { qrPairRoutes } from '../../../prod/src/routes/prod-src-routes-qr-pair.js';
import { QrPairingUnavailableError } from '../../../prod/src/lib/prod-src-lib-qr-pairing-errors.js';
import { config } from '../../../prod/src/prod-src-config.js';

const mac = '02:00:00:00:00:21';
const ip = '192.168.10.42';
const code = 'NEX7K2'.slice(0, config.qr.pairingCodeLength);
const privateMarker = 'PRIVATE_QR_HTTP_TEST_ERROR';
const requestId = 'qr-http-security-fixture';
const unavailable = { status: 'error', message: 'Dieser Zugangscode ist nicht verfügbar. Bitte wende dich an deinen Gastgeber.' };
const temporary = { status: 'error', message: 'Die Geräteprüfung ist derzeit nicht verfügbar. Bitte versuche es gleich erneut.' };
const claim = { qrAccessTokenId: 248, pairingSessionId: 100, registrationId: 501, deviceId: 601, accessType: 'day' as const, accessDurationHours: 24 };
const success = { status: 'ok' as const, message: 'Fixture WLAN active', registrationId: 501, deviceId: 601, profile: 'fixture-guest', startsAt: '2026-01-01T12:00:00.000Z', endsAt: '2026-01-02T12:00:00.000Z' };
type State = { events: string[]; host: { address?: string; 'mac-address'?: string } | null; hostFails: boolean; budgetAllowed: boolean; budgetFails: boolean; claimError: 'none' | 'unavailable' | 'unexpected'; activationFails: boolean; completionFails: boolean; lastBudget: unknown; lastClaim: unknown; lastCompletion: unknown };
const count = (s: State, name: string) => s.events.filter(event => event === name).length;
function noClaimOrActivation(s: State): void {
  for (const name of ['claim', 'activate', 'complete', 'fail']) assert.equal(count(s, name), 0, name);
}
async function withPortal(run: (app: FastifyInstance, s: State) => Promise<void>): Promise<void> {
  const s: State = { events: [], host: { address: ip, 'mac-address': mac }, hostFails: false, budgetAllowed: true, budgetFails: false, claimError: 'none', activationFails: false, completionFails: false, lastBudget: undefined, lastClaim: undefined, lastCompletion: undefined };
  const app = Fastify({ logger: false, trustProxy: false, requestIdHeader: 'x-request-id' });
  try {
    await qrPairRoutes(app, {
      mikrotikClient: { async findHotspotHost() { s.events.push('host'); if (s.hostFails) throw new Error(privateMarker); return s.host; } },
      async reserveBudget(input) {
        s.events.push('budget'); s.lastBudget = input;
        if (s.budgetFails) throw new Error(privateMarker);
        return s.budgetAllowed ? { allowed: true } : { allowed: false, retryAfter: 37 };
      },
      async claimPairing(input) {
        s.events.push('claim'); s.lastClaim = input;
        if (s.claimError === 'unavailable') throw new QrPairingUnavailableError();
        if (s.claimError === 'unexpected') throw new Error(privateMarker);
        return { ...claim };
      },
      async activateAccess(registrationId, _logger, deviceId) {
        s.events.push('activate');
        assert.equal(registrationId, claim.registrationId); assert.equal(deviceId, claim.deviceId);
        if (s.activationFails) throw new Error(privateMarker);
        return { ...success };
      },
      async completeActivation(input) {
        s.events.push('complete'); s.lastCompletion = input;
        if (s.completionFails) throw new Error(privateMarker);
      },
      async failActivation() { s.events.push('fail'); throw new Error('Terminal failure must not be invoked for partial outcomes'); }
    });
    await run(app, s);
  } finally { await app.close(); }
}
function post(app: FastifyInstance, payload: Record<string, unknown> = { pairingCode: code, clientMac: mac }, sourceIp = ip) {
  return app.inject({ method: 'POST', url: '/qr/pair', remoteAddress: sourceIp, headers: { 'x-request-id': requestId }, payload });
}

test('QR HTTP: malformed field types and invalid formats stop before router, budget and claim', async () => {
  for (const payload of [{}, { pairingCode: '', clientMac: '' }, { pairingCode: 1234, clientMac: mac }, { pairingCode: [code], clientMac: mac }, { pairingCode: {}, clientMac: mac }, { pairingCode: code, clientMac: 1234 }, { pairingCode: code, clientMac: [] }, { pairingCode: code, clientMac: null }, { pairingCode: '0' + code.slice(1), clientMac: mac }, { pairingCode: code.slice(1), clientMac: mac }, { pairingCode: code + '2', clientMac: mac }]) {
    await withPortal(async (app, s) => {
      const reply = await post(app, payload);
      assert.equal(reply.statusCode, 400, reply.body); assert.deepEqual(reply.json(), unavailable);
      assert.deepEqual(s.events, []);
    });
  }
});

test('QR HTTP: foreign request IP is rejected before router lookup and budget use', async () => {
  await withPortal(async (app, s) => {
    const reply = await post(app, undefined, '203.0.113.10');
    assert.equal(reply.statusCode, 403); assert.deepEqual(reply.json(), unavailable); assert.deepEqual(s.events, []);
  });
});

test('QR HTTP: mismatched guest IP, wrong MAC, foreign router IP and absent host never consume budgets', async () => {
  for (const scenario of ['source-mismatch', 'mac-mismatch', 'foreign-host', 'missing-host']) await withPortal(async (app, s) => {
    if (scenario === 'mac-mismatch') s.host = { address: ip, 'mac-address': '02:00:00:00:00:99' };
    if (scenario === 'foreign-host') s.host = { address: '192.0.2.99', 'mac-address': mac };
    if (scenario === 'missing-host') s.host = null;
    const reply = await post(app, undefined, scenario === 'source-mismatch' ? '192.168.10.43' : ip);
    assert.equal(reply.statusCode, 403, reply.body); assert.deepEqual(reply.json(), unavailable);
    assert.deepEqual(s.events, ['host']); noClaimOrActivation(s);
  });
});

test('QR HTTP: body IP and forwarded headers cannot substitute the target source IP', async () => {
  await withPortal(async (app, s) => {
    const reply = await app.inject({ method: 'POST', url: '/qr/pair', remoteAddress: '203.0.113.10', headers: { 'x-forwarded-for': ip, 'x-real-ip': ip }, payload: { pairingCode: code, clientMac: mac, clientIp: ip } });
    assert.equal(reply.statusCode, 403); assert.deepEqual(s.events, []);
  });
});

test('QR HTTP: router failure fails closed without budget, claim or private error disclosure', async () => {
  await withPortal(async (app, s) => {
    s.hostFails = true;
    const reply = await post(app);
    assert.equal(reply.statusCode, 503); assert.deepEqual(reply.json(), temporary);
    assert.deepEqual(s.events, ['host']); assert.equal(reply.body.includes(privateMarker), false);
  });
});

for (const broken of [false, true]) {
  test(broken ? 'QR HTTP: budget failure blocks claim after target authorization' : 'QR HTTP: exhausted budget returns 429 and Retry-After after target authorization', async () => {
    await withPortal(async (app, s) => {
      s.budgetAllowed = false; s.budgetFails = broken;
      const reply = await post(app);
      assert.equal(reply.statusCode, broken ? 503 : 429);
      assert.deepEqual(reply.json(), broken ? temporary : unavailable);
      assert.equal(reply.headers['retry-after'], broken ? undefined : '37');
      assert.deepEqual(s.events, ['host', 'budget']);
      assert.deepEqual(s.lastBudget, { sourceIp: ip, clientMac: mac }); noClaimOrActivation(s);
      assert.equal(reply.body.includes(privateMarker), false);
    });
  });
}

for (const reason of ['unavailable', 'unexpected'] as const) {
  test('QR HTTP: rejected claim never reaches activation: ' + reason, async () => {
    await withPortal(async (app, s) => {
      s.claimError = reason;
      const reply = await post(app);
      assert.equal(reply.statusCode, reason === 'unavailable' ? 400 : 500);
      assert.deepEqual(reply.json(), unavailable); assert.deepEqual(s.events, ['host', 'budget', 'claim']);
      assert.equal(reply.body.includes(privateMarker), false);
    });
  });
}

test('QR HTTP: successful flow authorizes before budgeting and pins server-selected IDs', async () => {
  for (const sourceIp of [ip, '::ffff:' + ip]) await withPortal(async (app, s) => {
    const reply = await post(app, { pairingCode: ` ${code.toLowerCase()} `, clientMac: mac, registrationId: 999, deviceId: 999 }, sourceIp);
    assert.equal(reply.statusCode, 200, reply.body); assert.deepEqual(reply.json(), success);
    assert.deepEqual(s.events, ['host', 'budget', 'claim', 'activate', 'complete']);
    assert.deepEqual(s.lastClaim, { pairingCode: code, clientMac: mac, clientIp: ip, requestId });
    assert.deepEqual(s.lastCompletion, { qrAccessTokenId: claim.qrAccessTokenId, pairingSessionId: claim.pairingSessionId, registrationId: claim.registrationId, deviceId: claim.deviceId, accessType: claim.accessType, requestId });
    assert.equal(count(s, 'fail'), 0);
  });
});

test('QR HTTP: activation error retains a retryable claim and never invokes terminal failure', async () => {
  await withPortal(async (app, s) => {
    s.activationFails = true;
    const reply = await post(app);
    assert.equal(reply.statusCode, 502);
    assert.deepEqual(reply.json(), { status: 'activation_pending', reason: 'qr_activation_pending', retryable: true, message: 'Die WLAN-Aktivierung ist noch nicht bestätigt. Bleibe mit dem Gäste-WLAN verbunden und versuche es erneut.' });
    assert.deepEqual(s.events, ['host', 'budget', 'claim', 'activate']);
    assert.equal(reply.body.includes(privateMarker), false);
  });
});

test('QR HTTP: completion error after successful activation never marks the QR failed', async () => {
  await withPortal(async (app, s) => {
    s.completionFails = true;
    const reply = await post(app);
    assert.equal(reply.statusCode, 503);
    assert.deepEqual(reply.json(), { status: 'activation_pending', reason: 'qr_completion_pending', retryable: true, message: 'Die WLAN-Anmeldung wurde ausgeführt, ihr QR-Abschluss ist noch ausstehend. Bleibe verbunden und versuche es erneut.' });
    assert.deepEqual(s.events, ['host', 'budget', 'claim', 'activate', 'complete']);
    assert.equal(count(s, 'fail'), 0); assert.equal(reply.body.includes(privateMarker), false);
  });
});

test('QR HTTP: explicit retry reauthorizes and preserves returned claim IDs', async () => {
  await withPortal(async (app, s) => {
    s.completionFails = true;
    assert.equal((await post(app)).statusCode, 503);
    s.completionFails = false;
    const reply = await post(app);
    assert.equal(reply.statusCode, 200); assert.deepEqual(reply.json(), success);
    assert.equal(count(s, 'host'), 2); assert.equal(count(s, 'budget'), 2); assert.equal(count(s, 'fail'), 0);
    // The claim is a double here; real transactional uniqueness is covered separately in DB tests.
    assert.deepEqual(s.lastClaim, { pairingCode: code, clientMac: mac, clientIp: ip, requestId });
  });
});
