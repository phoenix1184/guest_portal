import { readFileSync } from 'node:fs';

// Single place where tests read the production server code (TypeScript source or built JavaScript).
// Tests cut fragments out of it by text marker. When code moves out of admin-prod-src-server.ts into
// other modules, list that module in MODULES: the helper joins them, so markers keep working and the
// tests do not need to know the file layout.
const MODULES = [
  'admin-prod-src-server',
  'admin-prod-src-request-parsing',
  'admin-prod-src-views',
  'admin-prod-src-browser-state',
  'admin-prod-src-browser-reactivation',
  'admin-prod-src-browser-lifecycle',
  'admin-prod-src-browser-history',
  'admin-prod-src-browser-admin-tools',
  'admin-prod-src-browser-tabs',
  'admin-prod-src-guest-routes'
];

export function readServerSource(kind) {
  const [directory, extension] = kind === 'js' ? ['../dist/', '.js'] : ['../prod/src/', '.ts'];
  // The modules are joined into one text; module syntax (imports, exports) would break fragments that tests
  // evaluate, so it is removed.
  const strip = text => text.replace(/^import\b[^;]*;\n/gm, '').replace(/^export \{[^}]*\};\n/gm, '').replace(/^export (async function|function|const)/gm, '$1');
  return MODULES.map(name => strip(readFileSync(new URL(directory + name + extension, import.meta.url), 'utf8'))).join('\n');
}
