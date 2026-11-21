import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import * as i18n from '../dist/admin-prod-src-i18n.js';

const placeholders = text => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]).sort().join(',');
const sources = ['server', 'html', 'router-maintenance-ui', 'router-reconciliation-ui', 'views', 'guest-routes', 'browser-state', 'browser-reactivation', 'browser-lifecycle', 'browser-history', 'browser-admin-tools', 'browser-tabs']
  .map(name => readFileSync(new URL(`../prod/src/admin-prod-src-${name}.ts`, import.meta.url), 'utf8'));

test('admin i18n: en and de ship the same keys with the same placeholders', () => {
  assert.deepEqual(i18n.SUPPORTED_LANGUAGES, ['en', 'de']);
  const reference = i18n.CATALOGS.en;
  for (const language of i18n.SUPPORTED_LANGUAGES) {
    const catalog = i18n.CATALOGS[language];
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(reference).sort(), language);
    for (const [key, value] of Object.entries(catalog)) {
      assert.notEqual(value.trim(), '', `${language} ${key}`);
      assert.equal(placeholders(value), placeholders(reference[key]), `${language} ${key}`);
    }
  }
  for (const [key, value] of Object.entries(reference)) assert.doesNotMatch(value, /[äöüÄÖÜß]/, key);
});

test('admin i18n: every browser-script key used in the sources exists', () => {
  const ui = i18n.messagesWithPrefix('en', 'ui.');
  const keys = new Set(sources.flatMap(source => [...source.matchAll(/(?<![A-Za-z0-9_$.])M\(\s*["']([^"']+)["']/g)].map(m => m[1])));
  assert.ok(keys.size > 400);
  for (const key of keys) assert.ok(Object.hasOwn(ui, key), `ui.${key}`);
  assert.equal(sources.join('').includes('__gpT'), false);
});

test('admin i18n: runtime config and prelude work like in the guest portal', () => {
  const script = i18n.runtimeConfigScript('GUEST_ADMIN_CONFIG', {}, 'en');
  assert.match(script, /^window\.GUEST_ADMIN_CONFIG = Object\.freeze\(\{.*\}\);$/s);
  assert.doesNotMatch(script, /</);
  const window = {};
  new Function('window', script)(window);
  assert.equal(window.GUEST_ADMIN_CONFIG.language, 'en');
  assert.deepEqual(window.GUEST_ADMIN_CONFIG.languages, ['en', 'de']);
  assert.equal(window.GUEST_ADMIN_CONFIG.locale, i18n.localeFor('en'));
  assert.ok(Object.isFrozen(window.GUEST_ADMIN_CONFIG));
  const { M, uiLocale } = new Function('window', i18n.browserMessagesPrelude('GUEST_ADMIN_CONFIG') + ';return { M, uiLocale };')(window);
  assert.equal(M('close'), 'Close');
  assert.equal(M('approx_minutes_left', { n: 5 }), 'About 5 min left');
  assert.equal(M('missing_key'), 'missing_key');
  assert.equal(uiLocale, i18n.localeFor('en'));
  assert.throws(() => i18n.runtimeConfigScript('x;alert(1)'), /Invalid runtime config name/);
  assert.throws(() => i18n.browserMessagesPrelude('GUEST_ADMIN_CONFIG;alert(1)'), /Invalid runtime config name/);
  for (const source of [sources[6], sources[1], sources[3]]) assert.match(source, /\$\{browserMessagesPrelude\("GUEST_ADMIN_CONFIG"\)\}/);
  assert.match(sources[1], /<!-- i18n:runtime-config -->/);
});

test('admin i18n: browser language selects the admin language', async () => {
  const app = Fastify();
  i18n.registerLanguageHook(app);
  app.get('/', async () => ({ language: i18n.currentLanguage(), text: i18n.t('html.search') }));
  try {
    const english = await app.inject({ url: '/', headers: { 'accept-language': 'en-US,en;q=0.9' } });
    assert.deepEqual(english.json(), { language: 'en', text: 'Search' });
    assert.equal(english.headers['content-language'], 'en');
    const german = await app.inject({ url: '/', headers: { 'accept-language': 'de-CH' } });
    assert.deepEqual(german.json(), { language: 'de', text: 'Suchen' });
  } finally {
    await app.close();
  }
});

test('admin i18n: the language module is identical to the guest portal module (except catalog imports)', () => {
  const withoutImports = source => source.split('\n').filter(line => !/^import \{ (en|de)\b.*from ".*i18n-(en|de)\.js";$/.test(line)).join('\n');
  const admin = readFileSync(new URL('../prod/src/admin-prod-src-i18n.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('./app-sources/prod-src-lib-i18n.ts', import.meta.url), 'utf8');
  assert.equal(withoutImports(admin), withoutImports(app));
  assert.notEqual(withoutImports(admin), admin);
});

test('admin i18n: the language switcher links every language and marks the current one', () => {
  const html = i18n.languageSwitchHtml('en');
  assert.match(html, /^<nav class="language-switch" aria-label="Language">/);
  assert.match(html, /<a href="\?lang=en" lang="en" hreflang="en" aria-current="true">EN<\/a>/);
  assert.match(html, /<a href="\?lang=de" lang="de" hreflang="de">DE<\/a>/);
  assert.match(i18n.languageSwitchHtml('de'), /aria-label="Sprache"/);
  const page = readFileSync(new URL('../prod/src/admin-prod-src-html.ts', import.meta.url), 'utf8');
  assert.match(page, /<header>\s*<!-- i18n:language-switch -->/);
});
