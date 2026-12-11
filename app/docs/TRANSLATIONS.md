# Translations

The guest portal and the admin interface ship in English (`en`) and German (`de`).
Every user-visible text lives in a message catalog; English is the reference.

| Part | Catalogs | Module |
|---|---|---|
| Guest portal | `app/prod/src/i18n/prod-src-i18n-<lang>.ts` | `app/prod/src/lib/prod-src-lib-i18n.ts` |
| Admin | `admin/prod/src/admin-prod-src-i18n-<lang>.ts` | `admin/prod/src/admin-prod-src-i18n.ts` |

Both modules are identical except for their two catalog imports; the admin tests fail if they
drift apart. Change one, copy it to the other.

## How the language is chosen

1. `?lang=<code>` (language switcher in portal and admin; stored in the cookie `gp_lang` for one year)
2. cookie `gp_lang`
3. browser language (`Accept-Language`, q-values respected)
4. `DEFAULT_LANGUAGE`, else the language of `DEFAULT_LOCALE`, else `en`

Portal and admin behave the same. Operator notifications (Gotify) and
background jobs always use the default language (step 4). E-mails use the language of the
request that triggered them.

## Message keys

Keys are grouped by where the text is used:

| Prefix | Used in | How |
|---|---|---|
| `msg.*` | server messages (API errors, e-mail text, notifications) | `t("msg.key", { name })` |
| `html.*` | HTML rendered on the server | `${t("html.key")}`, attributes via `escapeHtmlAttribute()` |
| `page.*` | `app/public/index.html` | `{{t:page.key}}`, replaced by `renderPage()` |
| `ui.*` | browser scripts (`app/public/app.js`, admin scripts) | `M("key", { name })` |
| `meta.locale` | date and number format of the language | `localeFor(language)` |

Browser scripts work the same in portal and admin: the page loads a runtime config
(`/portal-runtime-config.js` or `/admin-runtime-config.js`, built by `runtimeConfigScript()`) with
`language`, `languages`, `locale` and all `ui.*` texts of the request language. Every browser
script starts with the prelude from `browserMessagesPrelude()`, which defines `M(key, params)` and
`uiLocale` (for `Intl` date formats). `app/public/app.js` contains this prelude verbatim between
`// <i18n-prelude …>` markers; a test fails if it differs.

Placeholders are written as `{name}` and must be the same in every language.
`t()` uses the language of the current request, `td()` the default language and
`tl(language, …)` an explicit one.

## Adding a language

Example: French (`fr`).

1. Copy the English catalogs:
   - `app/prod/src/i18n/prod-src-i18n-en.ts` → `prod-src-i18n-fr.ts`
   - `admin/prod/src/admin-prod-src-i18n-en.ts` → `admin-prod-src-i18n-fr.ts`
2. In the copies, rename the export (`export const fr: Readonly<Record<MessageKey, string>> = {`),
   import `MessageKey` from the English catalog (as the German catalog does) and translate
   all values. Keep the `{placeholders}` and leading/trailing spaces of text fragments.
   Set `meta.locale` (e.g. `fr-CH`).
3. Register the catalog in `CATALOGS` of both modules: `{ en, de, fr }`.
4. Run the type check and the developer tests (see [BUILDING.md](BUILDING.md)). A missing or
   extra key is a compile error; the tests also compare placeholders.

The language switcher and `Accept-Language` pick the new language up automatically.

## Texts that are not translated

- **Confirmation and protocol texts** of the admin maintenance functions (for example
  `DELETE REGISTRATION <id> PERMANENTLY` or `ROUTER IMPORT FOR REGISTRATIONS … CONFIRM`) and the
  confirmation sentences of the maintenance plans. They are stored with the job and compared
  verbatim by the database and the workers, so they stay English in every language.
- **Labels stored on the router or in the database** (for example `QR Tagesgast`).
- **Log messages and internal error identifiers** are English only.
