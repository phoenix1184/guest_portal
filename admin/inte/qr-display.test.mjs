import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import fastifyRateLimit from '@fastify/rate-limit';
import { displayState, qrDisplayToken, registerQrDisplay } from '../dist/admin-prod-src-qr-display.js';

const token = 'D'.repeat(40);
const origin = 'https://gast-admin.example.test';
const action = { origin, 'x-guest-admin-action': 'qr-display-issue' };

async function server({ tok = token, status = 'available' } = {}) {
  const calls = [];
  const deps = {
    async issue(type, name) {
      calls.push([type, name]);
      return { tokenId: 7, accessType: type, accessDurationHours: 24, displayLabel: 'Day guest', hostGuestName: name,
        rawToken: 'RAW-GUEST-TOKEN-' + 'x'.repeat(27), expiresAt: '2030-01-01T00:00:00.000Z' };
    },
    async lifecycle(id) { calls.push(['lifecycle', id]); return { tokenStatus: status }; }
  };
  const app = Fastify();
  // Like the real server: helmet sets X-Frame-Options globally.
  app.addHook('onRequest', async (_req, reply) => { reply.header('x-frame-options', 'DENY'); });
  await app.register(fastifyRateLimit, { global: false, max: 100, timeWindow: '1 minute' });
  registerQrDisplay(app, deps, { token: tok, publicBaseUrl: 'https://verify.example.test', adminOrigin: origin,
    frameAncestors: 'https://ha.example.test', hostGuestName: 'Homeassistant', ttlMinutes: 15 });
  await app.ready();
  return { app, calls };
}

test('token loading: absent, env, minimum length', () => {
  assert.equal(qrDisplayToken({}), null);
  assert.equal(qrDisplayToken({ QR_DISPLAY_TOKEN: token }), token);
  assert.throws(() => qrDisplayToken({ QR_DISPLAY_TOKEN: 'short' }), /at least 32/);
});

test('without a token no route exists', async () => {
  const { app } = await server({ tok: null });
  assert.equal((await app.inject({ url: `/qr-display/day/${token}` })).statusCode, 404);
  assert.equal((await app.inject({ url: '/qr-display/display.js' })).statusCode, 404);
});

test('wrong token gives 404 on page, issue and status and issues nothing', async () => {
  const { app, calls } = await server();
  const bad = 'E'.repeat(40);
  assert.equal((await app.inject({ url: `/qr-display/day/${bad}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/qr-display/day/${bad}/issue`, headers: action })).statusCode, 404);
  assert.equal((await app.inject({ url: `/qr-display/day/${bad}/status` })).statusCode, 404);
  assert.equal((await app.inject({ url: '/qr-display/holiday/' + token })).statusCode, 404);
  assert.deepEqual(calls, []);
});

test('page: embeddable only by Home Assistant, no inline script, no token echo', async () => {
  const { app } = await server();
  const res = await app.inject({ url: `/qr-display/day/${token}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-frame-options'], undefined);
  assert.match(res.headers['content-security-policy'], /frame-ancestors https:\/\/ha\.example\.test$/);
  assert.match(res.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.doesNotMatch(res.body, /<script>[^<]/);
  assert.ok(!res.body.includes(token));
  assert.match(res.body, /<script src="\/qr-display\/display\.js">/);
  assert.equal((await app.inject({ url: '/qr-display/display.js' })).statusCode, 200);
});

test('issue needs the same-origin action header, issues day only for "Homeassistant"', async () => {
  const { app, calls } = await server();
  const url = `/qr-display/day/${token}/issue`;
  assert.equal((await app.inject({ method: 'POST', url })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url, headers: { origin: 'https://evil.test', 'x-guest-admin-action': 'qr-display-issue' } })).statusCode, 403);
  assert.deepEqual(calls, []);
  const res = await app.inject({ method: 'POST', url, headers: action });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [['day', 'Homeassistant']]);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'qrSvgBase64']);
  assert.ok(!res.body.includes('RAW-GUEST-TOKEN'));
  const svg = Buffer.from(body.qrSvgBase64, 'base64').toString();
  assert.match(svg, /^<svg/);
});

test('status reports only the QR issued here and only four states', async () => {
  const { app, calls } = await server({ status: 'reserved' });
  const url = `/qr-display/day/${token}/status`;
  assert.deepEqual((await app.inject({ url })).json(), { state: 'ended' });
  assert.deepEqual(calls, []);
  await app.inject({ method: 'POST', url: `/qr-display/day/${token}/issue`, headers: action });
  assert.deepEqual((await app.inject({ url })).json(), { state: 'reserved' });
  assert.deepEqual(calls.at(-1), ['lifecycle', 7]);
});

test('displayState mapping', () => {
  assert.equal(displayState('available'), 'available');
  assert.equal(displayState('reserved'), 'reserved');
  for (const s of ['consumed', 'active', 'verified', 'pending']) assert.equal(displayState(s), 'done');
  for (const s of ['expired', 'replaced', 'revoked', 'cancelled', 'failed', 'weird', null, undefined]) assert.equal(displayState(s), 'ended');
});
