import { readServerSource } from './server-source.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadAdminStylesheet } from '../dist/admin-prod-src-stylesheet.js';
import { adminI18n } from './i18n-test-globals.mjs';

test('private Admin CSS takes precedence; only a missing file triggers neutral fallback', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'admin-css-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateFile = path.join(root, 'private-brand.css');
  const neutralFile = path.join(root, 'admin.css');
  await writeFile(neutralFile, 'body { color: black; }');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: 'body { color: black; }', source: 'neutral' });
  await writeFile(privateFile, 'body { color: navy; }');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: 'body { color: navy; }', source: 'private' });
  await writeFile(privateFile, '');
  assert.deepEqual(await loadAdminStylesheet(privateFile, neutralFile), { css: '', source: 'private' });
  await writeFile(privateFile, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(loadAdminStylesheet(privateFile, neutralFile), /at most 1 MiB/);
  await rm(privateFile);
  await mkdir(privateFile);
  await assert.rejects(loadAdminStylesheet(privateFile, neutralFile), /regular file/);
  await rm(privateFile, { recursive: true });
  await rm(neutralFile);
  await assert.rejects(loadAdminStylesheet(privateFile, neutralFile), { code: 'ENOENT' });
});

test('Admin CSS HTTP: production route retains authentication, headers, fallback and safe errors', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { default: Fastify } = await import('fastify');
  const { default: helmet } = await import('@fastify/helmet');
  const { registerAdminAuthGuard } = await import('../dist/admin-prod-src-auth-guard.js');
  const source = await readServerSource('ts');
  function block(marker) {
    const start = source.indexOf(marker);
    assert.ok(start >= 0, marker);
    assert.equal(source.indexOf(marker, start + marker.length), -1, marker);
    const end = source.indexOf('\n});', start);
    assert.ok(end > start);
    return source.slice(start, end + 4);
  }
  const root = await mkdtemp(path.join(tmpdir(), 'admin-css-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateFile = path.join(root, 'private-brand.css'), neutralFile = path.join(root, 'admin.css');
  const env = { ADMIN_AUTH_MODE: 'trusted-proxy', ADMIN_AUTH_USER_HEADER: 'x-authentik-username', ADMIN_PUBLIC_ORIGIN: 'https://admin.test.invalid', ADMIN_TRUSTED_PROXY_CIDRS: '192.0.2.0/24' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const app = Fastify({ logger: false, trustProxy: false });
  let reads = 0;
  try {
    Object.assign(process.env, env);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('app', 'fastifyHelmet', block('await app.register(fastifyHelmet, {'))(app, helmet);
    const helperStart = source.indexOf('function setNoStoreHeaders('), helperEnd = source.indexOf('// views: see admin-prod-src-views.ts');
    assert.ok(helperStart >= 0 && helperEnd > helperStart);
    const { default: ts } = await import('typescript');
    const helper = ts.transpileModule(source.slice(helperStart, helperEnd), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function('app', helper + block('app.addHook("onRequest", async (_request, reply) => {'))(app);
    registerAdminAuthGuard(app);
    new Function('app', 'loadAdminStylesheet', block('app.get("/admin.css", async (_request, reply) => {'))(app, () => { reads++; return loadAdminStylesheet(privateFile, neutralFile); });
    new Function('app', block('app.setErrorHandler((error, request, reply) => {'))(app);
    const inject = (method = 'GET', headers = { 'x-authentik-username': 'alice' }, remoteAddress = '192.0.2.10') => app.inject({ method, url: '/admin.css', headers, remoteAddress });
    await writeFile(neutralFile, 'body { color: black; }');
    assert.equal((await inject('GET', {})).statusCode, 401);
    assert.equal((await inject('GET', { 'x-authentik-username': 'alice' }, '203.0.113.10')).statusCode, 403);
    assert.equal(reads, 0);
    for (const method of ['GET', 'HEAD']) {
      const reply = await inject(method);
      assert.equal(reply.statusCode, 200);
      assert.match(reply.headers['content-type'], /^text\/css; charset=utf-8$/);
      assert.match(reply.headers['cache-control'], /no-store/);
      assert.equal(reply.headers['x-content-type-options'], 'nosniff');
      assert.match(reply.headers['content-security-policy'], /style-src[^;]*'self'/);
      assert.equal(reply.body, method === 'GET' ? 'body { color: black; }' : '');
    }
    await writeFile(privateFile, 'body { color: navy; }');
    assert.equal((await inject()).body, 'body { color: navy; }');
    await writeFile(privateFile, '');
    assert.equal((await inject()).body, '');
    await writeFile(privateFile, 'PRIVATE_CSS_FIXTURE'.repeat(100000));
    const failed = await inject();
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.includes('PRIVATE_CSS_FIXTURE'), false);
    assert.equal(failed.body.includes(root), false);
    assert.match(failed.headers['cache-control'], /no-store/);
    assert.equal((await inject('POST')).statusCode, 403);
  } finally {
    await app.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('Admin HTML: embedded stylesheet matches pinned private backup or uses external CSS', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const source = await readFile(new URL('../prod/src/admin-prod-src-html.ts', import.meta.url), 'utf8');
  const digest = text => createHash('sha256').update(text).digest('hex');
  const styles = [...source.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  if (styles.length === 0) {
    assert.doesNotMatch(source, /<style\b/i);
    assert.match(source, /<link\b[^>]*href=["']\/admin\.css(?:\?[^"']*)?["']/);
    return;
  }
  assert.equal(styles.length, 1);
  assert.equal(digest(source), '431418c1b118d64a332565411f37561196093fa1ce364e8684e98b93eb59c048');
  const strings = [];
  assert.equal(styles[0][1].includes('\u0001'), false);
  const css = styles[0][1].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, value => {
    const index = strings.push(value) - 1;
    return `\u0001${index}\u0002`;
  });
  const rules = [];
  let start = 0, depth = 0;
  for (let index = 0; index < css.length; index++) {
    if (css.startsWith('/*', index)) {
      const end = css.indexOf('*/', index + 2);
      assert.ok(end >= 0);
      if (depth === 0 && css.slice(start, index).trim() === '') {
        rules.push(css.slice(index, end + 2));
        start = end + 2;
      }
      index = end + 1;
      continue;
    }
    if (css[index] === '{') depth++;
    if (css[index] === '}') {
      depth--;
      assert.ok(depth >= 0);
      if (depth === 0) { rules.push(css.slice(start, index + 1)); start = index + 1; }
    }
  }
  assert.equal(depth, 0);
  assert.equal(css.slice(start).trim(), '');
  const compact = rules.map(rule => rule.trim().replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\u0001(\d+)\u0002/g, (_match, index) => strings[Number(index)])).join('\n') + '\n';
  assert.equal(Buffer.byteLength(compact), 25707);
  assert.equal(digest(compact), 'a9fac9b3095e83385fcb9ae361419b0454b6bc9aeab00f4692c9a7e39e4e1053');
  t.diagnostic('Reconstructed CSS matches the independently read private backup SHA-256; no private file loaded by this test.');
});
