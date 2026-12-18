import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { maskEmail, maskPhone, readApiToken, registerReadApi } from '../dist/admin-prod-src-read-api.js';

const token = 'T'.repeat(40);
const auth = { authorization: `Bearer ${token}` };

function fakePool(rows = []) {
  const statements = [];
  return { statements, async connect() {
    return { async query(sql, params) { statements.push({ sql: String(sql), params }); return { rows: String(sql).startsWith('SELECT') || String(sql).startsWith('\nSELECT') ? rows : [] }; }, release() {} };
  } };
}
async function server(pool, tok = token) {
  const app = Fastify(); registerReadApi(app, pool, tok, 7); await app.ready(); return app;
}

test('masking hides e-mail and phone but keeps their shape', () => {
  assert.equal(maskEmail('mama@example.ch'), 'm***@e***.ch');
  assert.equal(maskEmail(null), null);
  assert.equal(maskEmail('broken'), '***');
  assert.equal(maskPhone('+41 79 123 45 67'), '+41*******67');
  assert.equal(maskPhone('123'), '***');
});

test('token loading: env, file-less absence, minimum length', () => {
  assert.equal(readApiToken({}), null);
  assert.equal(readApiToken({ ADMIN_READ_TOKEN: token }), token);
  assert.throws(() => readApiToken({ ADMIN_READ_TOKEN: 'short' }), /at least 32/);
});

test('without a token no routes exist', async () => {
  const app = await server(fakePool(), null);
  assert.equal((await app.inject({ url: '/api/read/status' })).statusCode, 404);
});

test('missing, wrong or non-GET access is refused with 401', async () => {
  const app = await server(fakePool());
  assert.equal((await app.inject({ url: '/api/read/guests' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/read/guests', headers: { authorization: 'Bearer ' + 'x'.repeat(40) } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/read/guests', headers: { authorization: token } })).statusCode, 401);
  // No write route exists: POST finds nothing.
  assert.equal((await app.inject({ method: 'POST', url: '/api/read/guests', headers: auth, payload: {} })).statusCode, 404);
});

test('guests are masked, MAC and IP stay complete, every query is read-only', async () => {
  const pool = fakePool([{ id: 5, email: 'papa@example.ch', phone: '+41791234567', fullName: 'Papa',
    devices: [{ mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.10.20' }], qr: null }]);
  const app = await server(pool);
  const res = await app.inject({ url: '/api/read/guests?active=true&limit=5', headers: auth });
  assert.equal(res.statusCode, 200);
  const guest = res.json().guests[0];
  assert.equal(guest.email, 'p***@e***.ch');
  assert.match(guest.phone, /^\+41\*+67$/);
  assert.equal(guest.devices[0].mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(guest.devices[0].ip, '192.168.10.20');
  assert.equal(pool.statements[0].sql, 'BEGIN READ ONLY');
  assert.ok(pool.statements.every(s => !/^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)/i.test(s.sql)));
  assert.deepEqual(pool.statements.find(s => /LIMIT/.test(s.sql)).params, [null, true, 5, 0]);
});

test('guest detail validates the id and returns 404 for unknown guests', async () => {
  const app = await server(fakePool([]));
  assert.equal((await app.inject({ url: '/api/read/guests/abc', headers: auth })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/read/guests/7', headers: auth })).statusCode, 404);
});

test('devices filter normalises the MAC and status/events/config answer', async () => {
  const pool = fakePool([]);
  const app = await server(pool);
  assert.equal((await app.inject({ url: '/api/read/devices?mac=aa:bb:cc:dd:ee:ff', headers: auth })).statusCode, 200);
  assert.equal(pool.statements.find(s => /FROM public.registration_devices/.test(s.sql)).params[0], 'AA:BB:CC:DD:EE:FF');
  assert.equal((await app.inject({ url: '/api/read/status', headers: auth })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/read/events?hours=9999&limit=9999', headers: auth })).statusCode, 200);
  assert.deepEqual(pool.statements.filter(s => /admin_audit_log/.test(s.sql)).at(-1).params, [720, 500]);
  const config = (await app.inject({ url: '/api/read/config', headers: auth })).json();
  assert.deepEqual(Object.keys(config).sort(), ['adminAuthMode', 'defaultLocale', 'guestWifiSsid', 'note', 'qrTokenTtlMinutes']);
  assert.equal(config.qrTokenTtlMinutes, 7);
});
