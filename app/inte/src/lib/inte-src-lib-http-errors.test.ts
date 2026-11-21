import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { errorCategory, installHttpErrorHandler, logSafeFailure, PublicHttpError } from '../../../prod/src/lib/prod-src-lib-http-errors.js';

const secret = 'PRIVATE_SQL_PASSWORD_TOKEN_OTP';
function harness(level = 'debug') {
  const logs: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { logs.push(String(chunk)); callback(); } });
  const app = Fastify({ bodyLimit: 128, logger: { level, stream },
    logController: new LogController({ disableRequestLogging: true }) });
  installHttpErrorHandler(app);
  return { app, logs };
}

test('HTTP errors: safe categories, nested causes, cycles and hostile code properties', () => {
  for (const [code, category] of [['ECONNREFUSED', 'dependency_unavailable'], ['40P01', 'database_contention'], ['23505', 'database_constraint']]) {
    assert.equal(errorCategory(new Error(secret, { cause: { code, detail: secret } })), category);
  }
  const circular: Record<string, unknown> = {};
  circular.cause = circular;
  assert.equal(errorCategory(circular), 'unexpected_failure');
  assert.equal(errorCategory({ code: { toString() { throw new Error(secret); } } }), 'unexpected_failure');
  assert.equal(errorCategory(new Proxy({}, { get() { throw new Error(secret); } })), 'unexpected_failure');
});

for (const level of ['debug', 'info', 'warn', 'error']) {
  test(`HTTP errors: no private response or log data at ${level}`, async () => {
    const { app, logs } = harness(level);
    app.get('/failure', async () => {
      throw Object.assign(new Error(secret), { detail: secret, query: secret, password: secret,
        token: secret, stack: secret, cause: { code: 'ECONNREFUSED', detail: secret } });
    });
    try {
      const response = await app.inject('/failure?token=' + secret);
      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), { status: 'error', reason: 'temporarily_unavailable',
        message: 'Die Anfrage ist vorübergehend nicht verfügbar. Bitte versuche es später erneut.' });
      assert.match(String(response.headers['cache-control']), /no-store/);
      assert.equal(response.body.includes(secret), false);
      assert.equal(logs.join('').includes(secret), false);
      const entries = logs.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.ok(entries.some(entry => entry.level === 50 && entry.reason === 'dependency_unavailable'));
      assert.equal(entries.some(entry => entry.level === 20), level === 'debug');
      assert.equal(entries.some(entry => entry.err !== undefined || entry.stack !== undefined || entry.query !== undefined), false);
    } finally { await app.close(); }
  });
}

test('HTTP errors: public errors use catalog messages and warn, never mutated exception text', async () => {
  const { app, logs } = harness();
  app.get('/conflict', async () => {
    const error = new PublicHttpError('device_limit_reached');
    error.message = secret;
    throw error;
  });
  try {
    const response = await app.inject('/conflict');
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().reason, 'device_limit_reached');
    assert.equal(response.body.includes(secret), false);
    assert.equal(logs.join('').includes(secret), false);
    const entries = logs.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(entries.some(entry => entry.level === 40));
    assert.equal(entries.some(entry => entry.level === 50), false);
  } finally { await app.close(); }
});

test('HTTP errors: unknown errors and database constraints remain neutral internal errors', async () => {
  for (const code of [undefined, '23505']) {
    const { app, logs } = harness();
    app.get('/failure', async () => { throw Object.assign(new Error(secret), { code }); });
    try {
      const response = await app.inject('/failure');
      assert.equal(response.statusCode, 500);
      assert.equal(response.json().reason, 'internal_error');
      assert.equal((response.body + logs.join('')).includes(secret), false);
    } finally { await app.close(); }
  }
});

test('HTTP errors: malformed JSON, excessive bodies and unsupported types are sanitized before route execution', async () => {
  const { app, logs } = harness();
  let calls = 0;
  app.post('/parse', async () => { calls++; return { status: 'ok' }; });
  try {
    for (const [type, body, expected] of [['application/json', '{' + secret, 400],
      ['application/json', JSON.stringify({ value: secret.repeat(10) }), 413],
      ['application/x-unsupported', secret, 415]] as const) {
      const response = await app.inject({ method: 'POST', url: '/parse', headers: { 'content-type': type }, payload: body });
      assert.equal(response.statusCode, expected);
      assert.equal(response.json().status, 'error');
      assert.match(String(response.headers['cache-control']), /no-store/);
      assert.equal((response.body + logs.join('')).includes(secret), false);
    }
    assert.equal(calls, 0);
  } finally { await app.close(); }
});

test('HTTP errors: rate limit status and Retry-After survive central sanitization', async () => {
  const { app } = harness();
  await app.register(rateLimit, { max: 1, timeWindow: '1 minute' });
  app.get('/limited', async () => ({ status: 'ok' }));
  try {
    assert.equal((await app.inject('/limited')).statusCode, 200);
    const response = await app.inject('/limited');
    assert.equal(response.statusCode, 429);
    assert.ok(Number(response.headers['retry-after']) > 0);
    assert.equal(response.json().status, 'error');
    assert.match(String(response.headers['cache-control']), /no-store/);
  } finally { await app.close(); }
});

test('HTTP errors: explicit route responses and recovery metadata are not rewritten', async () => {
  const { app } = harness();
  const body = { status: 'error', reason: 'activation_failed', registrationId: 1, deviceId: 2 };
  app.post('/known', async (_request, reply) => reply.code(502).send(body));
  try {
    const response = await app.inject({ method: 'POST', url: '/known' });
    assert.equal(response.statusCode, 502);
    assert.deepEqual(response.json(), body);
  } finally { await app.close(); }
});

test('HTTP errors: failing log sinks never prevent response handling', () => {
  const fail = () => { throw new Error(secret); };
  assert.doesNotThrow(() => logSafeFailure({ error: fail, warn: fail, debug: fail }, 'guest_test_failed', new Error(secret)));
});
