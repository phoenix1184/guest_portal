import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readServerSource } from './server-source.mjs';

// The /qr-display/* page was replaced by POST /api/ha/qr/issue; the old routes must not come back by accident.
test('legacy /qr-display routes stay removed', () => {
  assert.equal(existsSync(new URL('../dist/admin-prod-src-qr-display.js', import.meta.url)), false);
  assert.equal(existsSync(new URL('../prod/src/admin-prod-src-qr-display.ts', import.meta.url)), false);
  assert.equal(/qr-display|QR_DISPLAY_TOKEN/.test(readServerSource('ts')), false);
  assert.match(readServerSource('ts'), /\/api\/ha\/qr\/issue/);
});
