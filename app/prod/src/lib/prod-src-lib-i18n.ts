import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance } from "fastify";
import { en, type MessageKey } from "../i18n/prod-src-i18n-en.js";
import { de } from "../i18n/prod-src-i18n-de.js";

/**
 * Translations.
 *
 * Every user-visible text lives in a catalog (see the two catalog imports above).
 * `en` is the reference: its keys define MessageKey, every other catalog must provide
 * exactly the same keys (a missing or extra key is a compile error).
 *
 * Adding a language: copy the English catalog to the same name with <lang>, translate the
 * values and register it in CATALOGS below.
 */
export type Catalog = Readonly<Record<MessageKey, string>>;
export type { MessageKey };

export const CATALOGS = { en, de } as const satisfies Record<string, Catalog>;
export type Language = keyof typeof CATALOGS;
export const SUPPORTED_LANGUAGES = Object.keys(CATALOGS) as Language[];

export const LANGUAGE_COOKIE = "gp_lang";
export const LANGUAGE_QUERY = "lang";

export function normalizeLanguage(value: unknown): Language | null {
  if (typeof value !== "string" || value.length > 35) return null;
  const base = value.trim().toLowerCase().split(/[-_]/)[0];
  return (SUPPORTED_LANGUAGES as string[]).includes(base) ? (base as Language) : null;
}

/** Fallback language of the installation: DEFAULT_LANGUAGE, else derived from DEFAULT_LOCALE, else English. */
export function defaultLanguage(): Language {
  return normalizeLanguage(process.env.DEFAULT_LANGUAGE) ??
    normalizeLanguage(process.env.DEFAULT_LOCALE) ?? "en";
}

/** Best supported language from an Accept-Language header (RFC 9110 q-values). */
export function languageFromAcceptLanguage(header: string | undefined): Language | null {
  if (!header || header.length > 512) return null;
  const ranked = header.split(",").slice(0, 20).map((part, index) => {
    const [tag, ...params] = part.trim().split(";");
    const q = params.map(p => p.trim()).find(p => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    return { tag, weight: Number.isFinite(weight) ? weight : 0, index };
  }).filter(entry => entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const entry of ranked) {
    const language = normalizeLanguage(entry.tag);
    if (language) return language;
  }
  return null;
}

export function languageFromCookie(header: string | undefined): Language | null {
  if (!header || header.length > 4096) return null;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === LANGUAGE_COOKIE) return normalizeLanguage(rest.join("="));
  }
  return null;
}

/** Order: explicit ?lang= > cookie > browser (Accept-Language) > installation default. */
export function resolveRequestLanguage(input: {
  query?: unknown; cookie?: string; acceptLanguage?: string;
}): { language: Language; explicit: Language | null } {
  const explicit = normalizeLanguage(input.query);
  const language = explicit ?? languageFromCookie(input.cookie) ??
    languageFromAcceptLanguage(input.acceptLanguage) ?? defaultLanguage();
  return { language, explicit };
}

const storage = new AsyncLocalStorage<{ language: Language }>();

export function currentLanguage(): Language {
  return storage.getStore()?.language ?? defaultLanguage();
}

export function runWithLanguage<T>(language: Language, fn: () => T): T {
  return storage.run({ language }, fn);
}

export type MessageParams = Readonly<Record<string, string | number>>;

function format(text: string, params?: MessageParams): string {
  if (!params) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

/** Translate for an explicit language. */
export function tl(language: Language, key: MessageKey, params?: MessageParams): string {
  return format(CATALOGS[language][key] ?? en[key], params);
}

/**
 * BCP 47 locale for dates and numbers: DEFAULT_LOCALE if it belongs to the language
 * (e.g. de-CH for de), otherwise the locale of the catalog ("meta.locale").
 */
export function localeFor(language: Language): string {
  const configured = process.env.DEFAULT_LOCALE?.trim();
  if (configured && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(configured) &&
    normalizeLanguage(configured) === language) return configured;
  return tl(language, "meta.locale");
}

/** Translate in the language of the current request (default language outside requests). */
export function t(key: MessageKey, params?: MessageParams): string {
  return tl(currentLanguage(), key, params);
}

/** Translate in the installation default language (operator notifications, background jobs). */
export function td(key: MessageKey, params?: MessageParams): string {
  return tl(defaultLanguage(), key, params);
}

/** All messages of a language whose key starts with a prefix (for the browser). */
export function messagesWithPrefix(language: Language, prefix: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(CATALOGS[language])) {
    if (key.startsWith(prefix)) result[key.slice(prefix.length)] = value;
  }
  return result;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character] as string);
}

export function isMessageKey(value: string): value is MessageKey {
  return Object.prototype.hasOwnProperty.call(en, value);
}

/** Language switcher: one link per supported language (?lang=xx stores the choice in a cookie). */
export function languageSwitchHtml(language: Language = currentLanguage()): string {
  const links = SUPPORTED_LANGUAGES.map(code =>
    `<a href="?${LANGUAGE_QUERY}=${code}" lang="${code}" hreflang="${code}"` +
    (code === language ? ' aria-current="true"' : "") + `>${code.toUpperCase()}</a>`).join("");
  return `<nav class="language-switch" aria-label="${escapeHtml(tl(language, "page.language"))}">${links}</nav>`;
}

/**
 * Translates a static page:
 *   {{t:page.key}}                  -> HTML-escaped message
 *   <html lang="..">                -> current language
 *   <!-- i18n:language-switch -->  -> language switcher
 */
export function renderPage(html: string, language: Language = currentLanguage()): string {
  return html
    .replace(/\{\{t:([A-Za-z0-9_.]+)\}\}/g, (_match, key: string) => {
      if (!isMessageKey(key)) throw new Error(`Unknown message key in page: ${key}`);
      return escapeHtml(tl(language, key));
    })
    .replace(/<html lang="[^"]*">/, `<html lang="${language}">`)
    .replace("<!-- i18n:language-switch -->", languageSwitchHtml(language));
}

/** Escapes a translated text for use inside an HTML attribute value. */
export function escapeHtmlAttribute(value: string): string {
  return escapeHtml(value);
}

/**
 * Browser texts – the same mechanism in guest portal and admin:
 *   runtimeConfigScript()    body of /portal-runtime-config.js and /admin-runtime-config.js:
 *                            window.<NAME> = { language, languages, locale, messages (ui.*), ...settings }
 *   browserMessagesPrelude() defines M(key, params) and uiLocale at the start of every browser script
 */
const RUNTIME_CONFIG_NAME = /^[A-Z][A-Z0-9_]*$/;

export function runtimeConfigScript(
  globalName: string, settings: Readonly<Record<string, unknown>> = {}, language: Language = currentLanguage()
): string {
  if (!RUNTIME_CONFIG_NAME.test(globalName)) throw new Error("Invalid runtime config name.");
  const value = {
    language, languages: SUPPORTED_LANGUAGES, locale: localeFor(language),
    messages: messagesWithPrefix(language, "ui."), ...settings
  };
  return `window.${globalName} = Object.freeze(${JSON.stringify(value).replace(/</g, "\\u003c")});`;
}

export function browserMessagesPrelude(globalName: string): string {
  if (!RUNTIME_CONFIG_NAME.test(globalName)) throw new Error("Invalid runtime config name.");
  return [
    `const i18nConfig = window.${globalName};`,
    "// Texts in the language chosen by the server (browser language / language switch).",
    "const i18nMessages = (i18nConfig && i18nConfig.messages) || {};",
    "const uiLocale = (i18nConfig && i18nConfig.locale) || undefined;",
    "const M = (key, params) => {",
    "  const text = Object.prototype.hasOwnProperty.call(i18nMessages, key) ? i18nMessages[key] : key;",
    "  return params",
    "    ? text.replace(/\\{([A-Za-z0-9_]+)\\}/g, (match, name) =>",
    "        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)",
    "    : text;",
    "};"
  ].join("\n");
}

/**
 * Resolves the language of every request and makes it available to t().
 * ?lang=xx additionally stores the choice in a cookie (language switcher).
 */
export function registerLanguageHook(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    const query = (request.query as Record<string, unknown> | undefined)?.[LANGUAGE_QUERY];
    const { language, explicit } = resolveRequestLanguage({
      query,
      cookie: request.headers.cookie,
      acceptLanguage: request.headers["accept-language"]
    });
    if (explicit) {
      reply.header("Set-Cookie", `${LANGUAGE_COOKIE}=${explicit}; Path=/; Max-Age=31536000; SameSite=Lax`);
    }
    reply.header("Content-Language", language);
    reply.header("Vary", "Accept-Language, Cookie");
    storage.run({ language }, done);
  });
}
