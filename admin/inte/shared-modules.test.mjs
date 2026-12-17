import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';

// app and admin are built separately and keep their own copies of these modules on purpose
// (no shared source). The copies must stay identical except for the import prefix, so that both
// sides make the same decisions. The pinned DB identity is the sole policy exception.
const modules = ['router-reconciliation', 'branding-assets', 'router-read-client', 'router-reference-inventory', 'db-boundary'];
const normalize = source => source.replace(/(from\s+['"])\.\/(?:admin-prod-src-|prod-src-lib-)/g, '$1./');

for (const name of modules) {
  test(`shared module ${name}: admin copy equals the app module`, () => {
    const admin = readFileSync(new URL(`../prod/src/admin-prod-src-${name}.ts`, import.meta.url), 'utf8');
    const fixture = new URL(`./app-sources/prod-src-lib-${name}.ts`, import.meta.url);
    const app = readFileSync(existsSync(fixture) ? fixture : new URL(`../../app/prod/src/lib/prod-src-lib-${name}.ts`, import.meta.url), 'utf8');
    if (name !== 'db-boundary') return assert.equal(normalize(admin), normalize(app));
    function checked(source, role) {
      const guard = `identity.role !== "${role}"`;
      assert.equal(source.split(guard).length, 2, `Expected one check for ${role}`);
      return normalize(source).replace(guard, 'identity.role !== "<expected>"');
    }
    assert.equal(checked(admin, 'guest_portal_admin_runtime'), checked(app, 'guest_portal_app_runtime'));
  });
}
