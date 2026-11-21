import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// app and admin are built separately and keep their own copies of these modules on purpose
// (no shared source). The copies must stay identical except for the import prefix, so that both
// sides make the same decisions. Change one, copy it to the other.
const modules = ['router-reconciliation', 'branding-assets', 'router-read-client', 'router-reference-inventory', 'db-boundary'];
const normalize = source => source.replace(/(from\s+['"])\.\/(?:admin-prod-src-|prod-src-lib-)/g, '$1./');

for (const name of modules) {
  test(`shared module ${name}: admin copy equals the app module`, () => {
    const admin = readFileSync(new URL(`../prod/src/admin-prod-src-${name}.ts`, import.meta.url), 'utf8');
    const app = readFileSync(new URL(`./app-sources/prod-src-lib-${name}.ts`, import.meta.url), 'utf8');
    assert.equal(normalize(admin), normalize(app));
  });
}
