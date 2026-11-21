import { readServerSource } from './server-source.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';

// The hook is extracted from the built server so that the test exercises the production code.
const built = readServerSource('js');
const start = built.indexOf('app.addHook("onSend"');
const end = built.indexOf('// Browser code of the approval page');
assert.ok(start >= 0 && end > start);
assert.equal(built.indexOf('app.addHook("onSend"', start + 1), -1, 'exactly one onSend hook');
const hookSource = built.slice(start, end);

async function withApp(run) {
  const app = Fastify({ logger: false });
  new Function('app', 'hasBrandingAsset', 'applyBrandingMarkers', 'brandingDirectory', 'languageSwitchHtml', hookSource)(
    app, async () => false, (html) => html.replace(/<!-- branding:[a-z]+ -->/g, ''), 'fixture', () => '<nav class="language-switch">x</nav>');
  const name = '<!-- i18n:language-switch --><!-- i18n:runtime-config --><!-- branding:logo -->';
  app.get('/json', async (_request, reply) => reply.type('application/json; charset=utf-8').send(JSON.stringify([{ fullName: name }])));
  app.get('/object', async () => [{ fullName: name }]);
  app.get('/html', async (_request, reply) => reply.type('text/html; charset=utf-8').send('<main><!-- i18n:language-switch --><!-- i18n:runtime-config --><!-- branding:logo --></main>'));
  app.get('/js', async (_request, reply) => reply.type('application/javascript; charset=utf-8').send('const m = "<!-- i18n:language-switch -->";'));
  await app.ready();
  try { await run(app, name); } finally { await app.close(); }
}

test('onSend markers: JSON bodies stay untouched and parseable even when a guest name contains a marker', async () => {
  await withApp(async (app, name) => {
    for (const url of ['/json', '/object']) {
      const reply = await app.inject({ url });
      assert.equal(reply.statusCode, 200);
      assert.deepEqual(JSON.parse(reply.body), [{ fullName: name }], url);
    }
  });
});

test('onSend markers: HTML pages still get the language switch, runtime config and branding handling', async () => {
  await withApp(async (app) => {
    const reply = await app.inject({ url: '/html' });
    assert.match(reply.body, /<nav class="language-switch">x<\/nav>/);
    assert.match(reply.body, /<script src="\/admin-runtime-config\.js"><\/script>/);
    assert.doesNotMatch(reply.body, /<!-- (i18n|branding):/);
  });
});

test('onSend markers: scripts are not rewritten either', async () => {
  await withApp(async (app) => {
    assert.equal((await app.inject({ url: '/js' })).body, 'const m = "<!-- i18n:language-switch -->";');
  });
});
