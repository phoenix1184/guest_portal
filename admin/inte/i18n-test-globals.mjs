// Test setup for translated sources.
// Server source slices (run via new Function) resolve t(), escapeHtmlAttribute() etc. globally.
// Browser script slices resolve M() and uiLocale like the prelude of every admin browser script
// (browserMessagesPrelude), fed by the runtime config (runtimeConfigScript).
// The expectations of the existing tests are written for the default language (German).
import * as adminI18n from '../dist/admin-prod-src-i18n.js';

globalThis.t ??= adminI18n.t;
globalThis.currentLanguage ??= adminI18n.currentLanguage;
globalThis.escapeHtmlAttribute ??= adminI18n.escapeHtmlAttribute;
globalThis.registerLanguageHook ??= adminI18n.registerLanguageHook;
globalThis.languageSwitchHtml ??= adminI18n.languageSwitchHtml;
globalThis.browserMessagesPrelude ??= adminI18n.browserMessagesPrelude;
globalThis.runtimeConfigScript ??= adminI18n.runtimeConfigScript;

// Same object the browser gets from /admin-runtime-config.js
export const adminRuntimeConfig = new Function('window', adminI18n.runtimeConfigScript('GUEST_ADMIN_CONFIG') + 'return window.GUEST_ADMIN_CONFIG;')({});
globalThis.GUEST_ADMIN_CONFIG ??= adminRuntimeConfig;
const prelude = new Function('window', adminI18n.browserMessagesPrelude('GUEST_ADMIN_CONFIG') + ';return { M, uiLocale };')({ GUEST_ADMIN_CONFIG: adminRuntimeConfig });
globalThis.M ??= prelude.M;
globalThis.uiLocale ??= prelude.uiLocale;

export { adminI18n };
