import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { CATALOGS } from '../../../prod/src/lib/prod-src-lib-i18n.js';

// Regression guard: operator notification and e-mail text must come from the catalogs (en + de).
const source = (name: string) => readFileSync(new URL(`../../../../prod/src/lib/${name}`, import.meta.url), 'utf8');

test('Hard-coded texts: Gotify message and OTP e-mail use catalog keys, not German literals', () => {
  const gotify = source('prod-src-lib-gotify.ts');
  for (const literal of ['"1 Tag"', '"unbegrenzt"', '"E-Mail"', '"QR-Code"', 'Neue Gastregistrierung',
    '**Name:**', '**E-Mail:**', '**MAC-Adresse:**', '**Client-IP:**', '**Methode:**', '**Gasttyp:**',
    '**Dauer:**', '**Aktiviert:**', '"### Referenz"']) {
    assert.equal(gotify.includes(literal), false, `prod-src-lib-gotify.ts still contains ${literal}`);
  }
  assert.equal(source('prod-src-lib-mail.ts').includes('"Wichtig:'), false, 'OTP e-mail text contains "Wichtig:"');
});

test('Hard-coded texts: new notification keys exist in every language and are translated', () => {
  const keys = ['msg.important_text', 'msg.gotify_new_registration_activated', 'msg.gotify_label_mac',
    'msg.gotify_label_guest_type', 'msg.gotify_label_duration', 'msg.gotify_label_activated',
    'msg.gotify_reference_heading', 'msg.gotify_one_day', 'msg.gotify_unlimited', 'msg.gotify_method_qr'];
  const catalogs = CATALOGS as unknown as Record<string, Record<string, string>>;
  for (const key of keys) {
    for (const [language, catalog] of Object.entries(catalogs)) {
      assert.equal(typeof catalog[key], 'string', `${language}: ${key}`);
      assert.ok(catalog[key]!.trim(), `${language}: ${key} is empty`);
    }
    assert.notEqual(catalogs.en![key], catalogs.de![key], `${key} is not translated`);
  }
});
