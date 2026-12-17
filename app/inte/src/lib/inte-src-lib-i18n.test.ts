import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import {
  CATALOGS, SUPPORTED_LANGUAGES, browserMessagesPrelude, currentLanguage, defaultLanguage, languageFromAcceptLanguage,
  languageFromCookie, localeFor, messagesWithPrefix, normalizeLanguage, registerLanguageHook,
  renderPage, resolveRequestLanguage, runtimeConfigScript, runWithLanguage, t, td, tl
} from '../../../prod/src/lib/prod-src-lib-i18n.js';

const placeholders = (text: string) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]).sort().join(',');

function withEnv(values: Record<string, string | undefined>, fn: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('i18n: en and de ship exactly the same keys with the same placeholders', () => {
  assert.deepEqual(SUPPORTED_LANGUAGES, ['en', 'de']);
  const reference = CATALOGS.en as Record<string, string>;
  for (const language of SUPPORTED_LANGUAGES) {
    const catalog = CATALOGS[language] as Record<string, string>;
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(reference).sort(), language);
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, 'string', `${language} ${key}`);
      assert.notEqual(value.trim(), '', `${language} ${key} is empty`);
      assert.equal(placeholders(value), placeholders(reference[key]), `${language} ${key} placeholders`);
    }
  }
});

test('i18n: the English catalog contains no German umlauts', () => {
  for (const [key, value] of Object.entries(CATALOGS.en)) assert.doesNotMatch(value, /[äöüÄÖÜß]/, key);
});

test('i18n: language tags are normalized to supported base languages', () => {
  assert.equal(normalizeLanguage('en'), 'en');
  assert.equal(normalizeLanguage('EN-us'), 'en');
  assert.equal(normalizeLanguage('de_CH'), 'de');
  assert.equal(normalizeLanguage('fr'), null);
  assert.equal(normalizeLanguage(''), null);
  assert.equal(normalizeLanguage(['en']), null);
  assert.equal(normalizeLanguage('e'.repeat(40)), null);
});

test('i18n: Accept-Language honours q-values and order and skips unsupported languages', () => {
  assert.equal(languageFromAcceptLanguage('fr-CH, fr;q=0.9, en;q=0.8, de;q=0.7'), 'en');
  assert.equal(languageFromAcceptLanguage('de;q=0.5, en;q=0.9'), 'en');
  assert.equal(languageFromAcceptLanguage('en;q=0, de'), 'de');
  assert.equal(languageFromAcceptLanguage('de-CH,de;q=0.9'), 'de');
  assert.equal(languageFromAcceptLanguage('fr, it'), null);
  assert.equal(languageFromAcceptLanguage(undefined), null);
  assert.equal(languageFromAcceptLanguage('en,'.repeat(300)), null);
});

test('i18n: cookie, explicit choice and default are resolved in the documented order', () => {
  assert.equal(languageFromCookie('a=1; gp_lang=en; b=2'), 'en');
  assert.equal(languageFromCookie('gp_lang=xx'), null);
  withEnv({ DEFAULT_LANGUAGE: undefined, DEFAULT_LOCALE: undefined }, () => {
    assert.equal(defaultLanguage(), 'en');
    assert.deepEqual(resolveRequestLanguage({}), { language: 'en', explicit: null });
    assert.deepEqual(resolveRequestLanguage({ acceptLanguage: 'en' }), { language: 'en', explicit: null });
    assert.deepEqual(resolveRequestLanguage({ acceptLanguage: 'en', cookie: 'gp_lang=de' }), { language: 'de', explicit: null });
    assert.deepEqual(resolveRequestLanguage({ acceptLanguage: 'de', cookie: 'gp_lang=de', query: 'en' }), { language: 'en', explicit: 'en' });
    assert.deepEqual(resolveRequestLanguage({ query: 'fr', acceptLanguage: 'en' }), { language: 'en', explicit: null });
  });
  withEnv({ DEFAULT_LANGUAGE: undefined, DEFAULT_LOCALE: 'en-US' }, () => assert.equal(defaultLanguage(), 'en'));
  withEnv({ DEFAULT_LANGUAGE: 'en', DEFAULT_LOCALE: 'de-CH' }, () => assert.equal(defaultLanguage(), 'en'));
  withEnv({ DEFAULT_LANGUAGE: 'fr', DEFAULT_LOCALE: 'fr-CH' }, () => assert.equal(defaultLanguage(), 'en'));
  withEnv({ DEFAULT_LANGUAGE: undefined, DEFAULT_LOCALE: 'de-CH' }, () => assert.equal(defaultLanguage(), 'de'));
});

test('i18n: t() follows the request language, td() always the installation default', () => {
  withEnv({ DEFAULT_LANGUAGE: 'de', DEFAULT_LOCALE: undefined }, () => {
    assert.equal(currentLanguage(), 'de');
    runWithLanguage('en', () => {
      assert.equal(currentLanguage(), 'en');
      assert.equal(t('msg.holiday_guest'), 'holiday guest');
      assert.equal(td('msg.holiday_guest'), 'Feriengast');
    });
    assert.equal(t('msg.holiday_guest'), 'Feriengast');
  });
  assert.equal(tl('en', 'page.language'), CATALOGS.en['page.language']);
});

test('i18n: localeFor keeps DEFAULT_LOCALE for its own language only', () => {
  withEnv({ DEFAULT_LOCALE: 'de-CH' }, () => {
    assert.equal(localeFor('de'), 'de-CH');
    assert.equal(localeFor('en'), CATALOGS.en['meta.locale']);
  });
  withEnv({ DEFAULT_LOCALE: 'de-AT' }, () => assert.equal(localeFor('de'), 'de-AT'));
  withEnv({ DEFAULT_LOCALE: 'de-CH"><script>' }, () => assert.equal(localeFor('de'), CATALOGS.de['meta.locale']));
  for (const language of SUPPORTED_LANGUAGES) assert.doesNotThrow(() => new Intl.DateTimeFormat(localeFor(language)));
});

test('i18n: renderPage translates, escapes and rejects unknown keys', () => {
  const page = '<html lang="de"><body><!-- i18n:language-switch --><h1>{{t:page.language}}</h1></body></html>';
  const english = renderPage(page, 'en');
  assert.match(english, /^<html lang="en">/);
  assert.match(english, /<nav class="language-switch"[^>]*>/);
  assert.match(english, /href="\?lang=en"[^>]*aria-current="true"/);
  assert.match(english, /href="\?lang=de"/);
  assert.ok(english.includes(`<h1>${CATALOGS.en['page.language']}</h1>`));
  assert.throws(() => renderPage('{{t:page.does_not_exist}}', 'en'), /Unknown message key/);
});

test('i18n: the guest portal page and app.js only use existing keys', () => {
  const html = readFileSync('public/index.html', 'utf8');
  for (const language of SUPPORTED_LANGUAGES) {
    const rendered = renderPage(html, language);
    assert.doesNotMatch(rendered, /\{\{t:/);
    assert.match(rendered, new RegExp(`<html lang="${language}">`));
  }
  assert.doesNotMatch(renderPage(html, 'en'), /[äöüÄÖÜß]/);
  const ui = messagesWithPrefix('en', 'ui.');
  const keys = [...readFileSync('public/app.js', 'utf8').matchAll(/\bM\(\s*["']([^"']+)["']/g)].map(m => m[1]);
  assert.ok(keys.length > 50);
  for (const key of keys) assert.ok(Object.prototype.hasOwnProperty.call(ui, key), `ui.${key}`);
});

test('i18n: the request hook sets language headers and remembers explicit choices', async () => {
  const app = Fastify();
  registerLanguageHook(app);
  app.get('/', async () => ({ language: currentLanguage(), text: t('msg.holiday_guest') }));
  try {
    const browser = await app.inject({ url: '/', headers: { 'accept-language': 'en-GB,en;q=0.9,de;q=0.5' } });
    assert.deepEqual(browser.json(), { language: 'en', text: 'holiday guest' });
    assert.equal(browser.headers['content-language'], 'en');
    assert.match(String(browser.headers.vary), /Accept-Language/);
    assert.equal(browser.headers['set-cookie'], undefined);

    const chosen = await app.inject({ url: '/?lang=de', headers: { 'accept-language': 'en' } });
    assert.equal(chosen.json().language, 'de');
    assert.equal(chosen.headers['set-cookie'], 'gp_lang=de; Path=/; Max-Age=31536000; SameSite=Lax');

    const remembered = await app.inject({ url: '/', headers: { 'accept-language': 'en', cookie: 'gp_lang=de' } });
    assert.equal(remembered.json().language, 'de');

    const invalid = await app.inject({ url: '/?lang=%3Cscript%3E', headers: { 'accept-language': 'en' } });
    assert.equal(invalid.json().language, 'en');
    assert.equal(invalid.headers['set-cookie'], undefined);
  } finally {
    await app.close();
  }
});

test('i18n: app.js uses exactly the shared browser prelude (same mechanism as the admin)', () => {
  const app = readFileSync('public/app.js', 'utf8');
  const block = app.match(/\/\/ <i18n-prelude GUEST_PORTAL_CONFIG>[^\n]*\n([\s\S]*?)\n\s*\/\/ <\/i18n-prelude>/);
  assert.ok(block, 'prelude markers missing in app.js');
  const normalize = (text: string) => text.split('\n').map(line => line.trim()).join('\n');
  assert.equal(normalize(block[1]), normalize(browserMessagesPrelude('GUEST_PORTAL_CONFIG')));
});

test('i18n: the runtime config carries language, locale and ui.* messages', () => {
  const window: any = {};
  new Function('window', runtimeConfigScript('GUEST_PORTAL_CONFIG', { guestWifiSsid: '</script>' }, 'en'))(window);
  const config = window.GUEST_PORTAL_CONFIG;
  assert.equal(config.language, 'en');
  assert.deepEqual(config.languages, ['en', 'de']);
  assert.equal(config.locale, localeFor('en'));
  assert.deepEqual(config.messages, messagesWithPrefix('en', 'ui.'));
  assert.equal(config.guestWifiSsid, '</script>');
  assert.doesNotMatch(runtimeConfigScript('GUEST_PORTAL_CONFIG', { guestWifiSsid: '</script>' }), /<\/script>/);
  const { M } = new Function('window', browserMessagesPrelude('GUEST_PORTAL_CONFIG') + ';return { M };')(window);
  const [key, value] = Object.entries(config.messages)[0] as [string, string];
  assert.equal(M(key), value);
});
