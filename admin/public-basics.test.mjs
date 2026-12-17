import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { registerAdminAuthGuard } from './dist/admin-prod-src-auth-guard.js';
import { loadAdminStylesheet } from './dist/admin-prod-src-stylesheet.js';
import { superadminRecoveryActions } from './dist/admin-prod-src-superadmin-action-policy.js';

const origin = 'https://admin.test.invalid';
const identity = { 'x-forwarded-user': 'fixture-admin' };
async function withAuth(run) {
  const env = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-forwarded-user', ADMIN_PUBLIC_ORIGIN: origin, ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const app = Fastify();
  try {
    Object.assign(process.env, env);
    registerAdminAuthGuard(app);
    app.route({ method: ['GET', 'POST'], url: '/probe', handler: async () => ({ ok: true }) });
    app.get('/healthz', async () => ({ ok: true }));
    await run(app);
  } finally {
    await app.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('Public auth: proxy identity and origin cannot be bypassed', async () => {
  await withAuth(async app => {
    const writes = { ...identity, origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
    for (const [options, status] of [
      [{}, 200],
      [{ headers: {} }, 401],
      [{ remoteAddress: '203.0.113.10' }, 403],
      [{ remoteAddress: '203.0.113.10', headers: { ...identity, 'x-forwarded-for': '192.0.2.10' } }, 403],
      [{ remoteAddress: '::ffff:192.0.2.10' }, 200],
      [{ method: 'POST', headers: writes, payload: '{}' }, 200],
      [{ method: 'POST', headers: identity }, 403],
      [{ method: 'POST', headers: { ...writes, origin: 'https://foreign.invalid' }, payload: '{}' }, 403],
      [{ method: 'POST', headers: { ...writes, 'sec-fetch-site': 'cross-site' }, payload: '{}' }, 403],
      [{ method: 'POST', headers: { ...writes, 'content-type': 'text/plain' }, payload: '{}' }, 415],
      [{ url: '/healthz', headers: {}, remoteAddress: '127.0.0.1' }, 200]
    ]) {
      const reply = await app.inject({ method: 'GET', url: '/probe', remoteAddress: '192.0.2.10', headers: identity, ...options });
      assert.equal(reply.statusCode, status, reply.body);
    }
  });
});

test('Public CSS: neutral fallback, private precedence, empty files and size guard', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'admin-public-css-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateFile = path.join(root, 'private.css'), neutralFile = path.join(root, 'neutral.css');
  await writeFile(neutralFile, 'body { color: black; }');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: 'body { color: black; }', source: 'neutral' });
  await writeFile(privateFile, 'body { color: navy; }');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: 'body { color: navy; }', source: 'private' });
  await writeFile(privateFile, '');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: '', source: 'private' });
  await writeFile(privateFile, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(loadAdminStylesheet(privateFile, neutralFile), /1 MiB/);
});

test('Public HTML: only external Admin CSS is referenced', async () => {
  const source = await readFile(new URL('./prod/src/admin-prod-src-html.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /<style\b/i);
  assert.match(source, /<link\b[^>]*href=["']\/admin\.css(?:\?[^"']*)?["']/);
});

test('Public policy: confirmed presence selects actions; unknown state fails closed', () => {
  for (const [database, router, expected] of [
    ['absent', 'present', ['import_router', 'delete_router']],
    ['present', 'absent', ['restore_router', 'delete_database']],
    ['present', 'present', ['delete_database', 'delete_router', 'delete_both']],
    ['absent', 'absent', []]
  ]) assert.deepEqual(superadminRecoveryActions({ database, router }), expected);
  for (const side of ['present', 'absent', 'unknown']) {
    assert.deepEqual(superadminRecoveryActions({ database: 'unknown', router: side }), []);
    assert.deepEqual(superadminRecoveryActions({ database: side, router: 'unknown' }), []);
  }
  for (const invalid of [null, {}, { database: true, router: false }]) {
    assert.throws(() => superadminRecoveryActions(invalid), /SUPERADMIN_PRESENCE_INVALID/);
  }
  assert.throws(() => superadminRecoveryActions({ database: 'absent', router: 'present' }).push('delete_both'), TypeError);
});

test('Public HTTP: production Helmet headers allow scripts only from self, without nonces', async () => {
  const source = await readFile(new URL('./prod/src/admin-prod-src-server.ts', import.meta.url), 'utf8');
  const marker = 'await app.register(fastifyHelmet, {';
  const start = source.indexOf(marker), end = source.indexOf('\n});', start);
  assert.ok(start >= 0 && end > start);
  assert.equal(source.indexOf(marker, start + marker.length), -1);
  const code = ts.transpileModule(source.slice(start, end + 4), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const app = Fastify();
  try {
    await new AsyncFunction('app', 'fastifyHelmet', code)(app, helmet);
    app.get('/', async (_request, reply) => reply.type('text/html').send('<script src="/admin.js"></script>'));
    for (let i = 0; i < 2; i++) {
      const reply = await app.inject('/');
      assert.equal(reply.statusCode, 200);
      assert.equal(reply.headers['x-content-type-options'], 'nosniff');
      assert.equal(reply.headers['x-frame-options'], 'DENY');
      assert.equal(reply.headers['referrer-policy'], 'no-referrer');
      const csp = String(reply.headers['content-security-policy']);
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /(?:^|;)\s*script-src 'self'(?:;|$)/);
      assert.doesNotMatch(csp, /nonce-/);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe/);
    }
  } finally { await app.close(); }
});
