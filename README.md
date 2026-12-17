# Guest Portal

A self-hosted guest Wi-Fi portal for **MikroTik RouterOS Hotspot**. Guests verify themselves
(e-mail one-time code, QR code pairing or optionally SMS) and the portal grants them time-limited
access on the router via the RouterOS REST API.

It ships as two Docker images:

| Image | Purpose | Required |
|---|---|---|
| `guest-portal` | Guest-facing portal: registration, verification, activation on the router, background workers (expiry, cleanup) | yes |
| `guest-portal-admin` | Admin UI: issue QR codes, view and revoke guests, router import and reconciliation | optional |

Both images are minimal: Alpine + the Node.js 24 runtime + a single bundled JavaScript file per
entry point. No `node_modules`, no npm, non-root user, read-only root filesystem friendly.

## How it works

### Guest flows

1. A device joins the guest WLAN. The MikroTik Hotspot redirects it to the portal and passes the
   device's MAC address (`?mac=…`).
2. The guest picks one of the verification methods:
   - **E-mail:** address (optional name, optional request for 30 days) → a 6-character code and a
     confirmation link arrive by mail → enter the code or open the link.
   - **SMS** (optional, `SMS_ENABLED=true`): mobile number from an allowed country
     (`SMS_ALLOWED_COUNTRIES`) → a **6-digit code** arrives by SMS → enter it. The code stands
     alone on its own line, the last line `@<portal domain> #<code>` lets iOS and Android offer it
     for AutoFill. Reopening the portal on the same device goes straight to the code entry
     (recognised by its MAC address) instead of sending a new SMS.
   - **QR code** (on by default, `QR_ENABLED=false` switches it off): the host issues a QR code in the admin UI. The guest scans it with a second
     device (for example a phone on mobile data), requests a pairing code there and enters that
     code on the device in the guest WLAN. Opening the QR link alone reserves nothing.
3. Before activating, the portal checks the device on the router: the client IP and the MAC
   address must belong to the same entry of the hotspot host table and lie in
   `GUEST_NETWORK_CIDR`. It then creates a hotspot user on the router and logs the device in.
4. Access lasts 24 hours (day guest) or 30 days (holiday guest). Self-service guests can request
   30 days; an administrator approves or rejects the request (see below).

### Admin UI

- **Day guest / Holiday guest:** issue a fresh QR code (optionally with the guest's name) and follow
  its state live.
- **History:** every registration and QR code, with search and filters (status, method, access
  type). The detail view shows registration, devices, router state and, for SMS, the code request.
- **Admin functions** per guest: change the name, extend the access, approve or reject a 30-day
  request, reactivate an expired guest, revoke all devices (and lift a manual revocation), delete
  the guest's data.
- **Router & database** (only with the superadmin password, `GUESTPORTAL_GODMODE_PASSWORD[_FILE]`):
  compare router and database, import router accounts, clean up orphaned entries in batches.
- **Approval page** `/holiday/<id>`: compact page for the link in the Gotify notification.

The admin UI only queues router changes (extension, revocation, …); background workers of the
portal carry them out and verify the result on the router. The database wakes them at once
(`NOTIFY guest_portal_work` from triggers on the queue tables); without notifications they check
every 30 s, and every 5 s while there is work. The portal also expires access and
removes old codes and sessions on its own.

### Security model

- **Devices:** activation needs a code or pairing code *and* the router confirming the device's
  IP/MAC pair in the guest network. Rate limits and budgets per address, phone number, device and
  in total protect against guessing and message flooding. Codes are stored only as HMAC.
- **SMS:** sent once per request; an unclear provider answer is never retried automatically.
  Provider-neutral: built-in seven.io adapter, a generic webhook for any provider, or your own
  adapter ([app/docs/SMS_PROVIDERS.md](app/docs/SMS_PROVIDERS.md)).
- **Browser:** no inline scripts. Both services send a Content Security Policy with
  `default-src 'none'`, `script-src 'self'` and `frame-ancestors 'none'`; pages and API
  answers are sent with `no-store`.
- **Admin:** local form or authenticated proxy. See [Admin authentication](#admin-authentication).
- **Database:** the application role has no elevated rights and no access to other databases;
  the services refuse to start otherwise.
- **Images:** no shell, no package manager, non-root, read-only root filesystem
  ([app/docs/BUILDING.md](app/docs/BUILDING.md)).

## Requirements

- Docker with Compose v2
- A MikroTik router with **RouterOS 7** (REST API enabled) and a configured Hotspot
- An SMTP account for sending verification codes
- A reverse proxy that terminates TLS (e.g. Traefik, Caddy, nginx)
- PostgreSQL: recommend 19 for new installs, not required. Choose a supported compatible release. Set POSTGRES_IMAGE and POSTGRES_VOLUME_TARGET together in .env. Official images: 18+ use /var/lib/postgresql; through 17 use /var/lib/postgresql/data. Existing installations without these settings retain 17-alpine and its original mount. Back up and migrate before changing major versions; changing the tag alone is not an upgrade.

## Quick start

```sh
git clone <this repository> guest-portal && cd guest-portal
cp .env.example .env
# edit .env: URLs, SMTP, MikroTik, passwords
# generate the encryption key:
openssl rand -hex 32        # -> HOTSPOT_CREDENTIAL_ENCRYPTION_KEY

docker compose up -d --build                  # database + guest portal
docker compose --profile admin up -d --build  # + admin UI (optional)
```

The portal listens on `127.0.0.1:3000`, the admin UI on `127.0.0.1:3001`. Point your reverse proxy
at these ports. Check `docker compose ps`: all services should become `healthy`.

## Configuration

All settings are environment variables and documented in [`.env.example`](.env.example).
Every secret can also be passed as a file: set `<NAME>_FILE=/path/to/file` instead of `<NAME>`.

Required groups:

- **Portal:** `PUBLIC_BASE_URL`, `VERIFY_PUBLIC_BASE_URL`, `GUEST_WIFI_SSID`, `GUEST_NETWORK_CIDR`,
  `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY`
- **E-mail:** `SMTP_*`
- **Router:** `MIKROTIK_BASE_URL`, `MIKROTIK_USERNAME`, `MIKROTIK_PASSWORD`
- **Database:** handled by `compose.yaml` (see below)

Optional: SMS verification with a provider of your choice (`SMS_*`: built-in seven.io adapter, a generic
webhook for any other provider, or your own adapter, see [app/docs/SMS_PROVIDERS.md](app/docs/SMS_PROVIDERS.md)),
push notifications via Gotify (`GOTIFY_*`),
limits and lifetimes of codes and access.

### Verification methods: switch off or hide

E-mail is always available. SMS and QR code can be switched on and off per installation:

| Variable | Default | Effect |
|---|---|---|
| `SMS_ENABLED` | `false` | `true` turns SMS verification on (needs the `SMS_*` settings) |
| `QR_ENABLED` | `true` | `false` turns QR pairing off |
| `SMS_SHOW_WHEN_DISABLED` | `true` | `false` removes the SMS tab completely while SMS is off |
| `QR_SHOW_WHEN_DISABLED` | `true` | `false` removes the QR tab completely while QR is off |

A method that is **switched off but shown** keeps its tab with a "Disabled" badge; its fields and
buttons are locked. A method that is **hidden** has no tab at all; if only e-mail is left, the
tab bar disappears too. The server enforces the switch regardless of the page: `/qr/pair` and the
QR scan pages (`/qr/<token>`) answer `503` while QR is off, and the SMS routes are not registered
while SMS is off. The admin UI is not affected by `QR_ENABLED`; it can still issue QR codes (they
simply cannot be redeemed until QR is switched on again).

### HTTP API

All public portal endpoints (e-mail, SMS and QR registration, device state, health, captive portal API) and the
read-only admin API for AI/MCP clients (`ADMIN_READ_TOKEN_FILE`, off by default) are documented in
[app/docs/API.md](app/docs/API.md).

### Day-guest QR codes (optional)

See [QR setup and tablet account changes](admin/docs/QR_DISPLAY.md). Check build support before configuring Home Assistant. Never put a permanent issuance credential in a dashboard URL.

### Reverse proxy and client IPs

The portal needs the real client IP of a guest to find the device on the router. Behind a reverse
proxy set `APP_TRUST_PROXY=true` and list the proxy address in `APP_TRUSTED_PROXY_CIDRS`.
With the default compose network, a proxy running on the host connects from `172.31.250.1`.

### Admin authentication

Select `ADMIN_AUTH_MODE=trusted-proxy` for external authentication or `local` for the built-in form. Blank, unset and legacy `none` now require local login credentials. No fallback on proxy failures. See [setup and migration](admin/docs/ADMIN_LOGIN.md), also included in the admin image at `/app/docs/ADMIN_LOGIN.md`.

### Branding

Both images ship a neutral look. Mount a branding directory to customise it:

| File | Portal: `/run/branding/app/` | Admin: `/run/branding/admin/` |
|---|---|---|
| `custom.css` | replaces the neutral stylesheet | replaces the neutral stylesheet |
| `logo.svg` / `logo.png` / `logo.webp` | shown in the page header (`.brand-logo`) | shown in the page header (`.brand-logo`) |
| `favicon.svg` / `favicon.png` / `favicon.ico` | browser icon | browser icon |

Logo and favicon are only inserted into the pages when the file exists (max. 1 MB each) and are
served under `/branding/logo` and `/branding/favicon`. Only these fixed names are read from the
directory. See the commented `volumes` in [`compose.yaml`](compose.yaml).

### 30-day access (holiday guests)

Self-service guests (e-mail, SMS) can **request** 30 days, but always start with 24 hours.
The request is shown in the admin UI (history entry, chip "30 days requested"); under
*Admin functions → Access* an administrator approves or rejects it:

- approval extends the access to **30 days from the start of access** and switches the router
  accounts to the profile `holiday` (verified by the same worker as ordinary extensions);
- if the 24 hours expired in the meantime, approval reactivates the previous devices
  (possible up to 7 days after the request);
- rejection keeps the 24 hours. The guest is not notified either way.

With `GUEST_ADMIN_PUBLIC_URL` set, the Gotify notification of such a registration links to a
compact approval page (`/holiday/<id>`): guest summary, new end and the buttons "approve" and
"reject". Opening the link decides nothing; the page uses the same protected API as the admin UI. QR codes issued by an administrator as holiday guest need no approval.

Database change: [`app/migrations/20261122-holiday-approval.sql`](app/migrations/20261122-holiday-approval.sql)
(already contained in `app/init_guest_portal.sql` for new installations).

### Languages

The portal and the admin interface ship in **English (`en`)** and **German (`de`)**.

- Portal and admin get the language of the browser (`Accept-Language`). The language switcher in
  the page header overrides it and is remembered in the cookie `gp_lang` (also via `?lang=en`).
- Verification e-mails use the language of the guest, the verification link keeps it.
- `DEFAULT_LANGUAGE` (`en` | `de`) is only the fallback when the browser asks for none of the
  supported languages. Without it the language of `DEFAULT_LOCALE` is used, otherwise English.
  Operator notifications (Gotify) always use this default language.
- `DEFAULT_LOCALE` formats dates for its own language (e.g. `de-CH`); other languages use the
  locale of their catalog.

Adding a language: see [`app/docs/TRANSLATIONS.md`](app/docs/TRANSLATIONS.md).

## Database

Fresh installs require three distinct random passwords in `.env` (run `openssl rand -hex 32` separately for each): `POSTGRES_SUPERUSER_PASSWORD` for bootstrap, `GUEST_PORTAL_DB_PASSWORD` for `guest_portal_app_runtime`, and `ADMIN_DB_PASSWORD` for `guest_portal_admin_runtime`. Both roles are provisioned even if the optional admin service is disabled. Neither service receives the other password or the superuser password.

The dedicated PostgreSQL cluster uses a NOLOGIN owner (`guest_portal_admin`). See `deploy/postgres/initdb/10-guest-portal.sh` and `runtime-grants.inc` for schema setup, per-service privileges and connection restrictions. Runtime logins only accept TCP with SCRAM to `guest_portal`. Keep this cluster dedicated: adding a database with PUBLIC CONNECT will fail the service startup checks even though pg_hba blocks access.

Existing volumes are NOT migrated by Compose. Back up first and retain the old images and configuration until the roles, grants, passwords and connection policies have been migrated and verified separately. Never delete an existing volume to trigger initialization. Do not run this bootstrap on a shared server. Changing `.env` alone does not rotate existing passwords.

Back up the `db-data` volume regularly, e.g. with `pg_dump` from the `db` container.

**Updating an existing installation:** apply the migrations in `app/migrations/` that are newer than
your installation, in file-name order, as role `guest_portal_admin` (new installations need none,
`app/init_guest_portal.sql` already contains them):

```sh
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d guest_portal -c "SET ROLE guest_portal_admin" -f -   < app/migrations/20261129-neutral-display-labels.sql
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d guest_portal -c "SET ROLE guest_portal_admin" -f - \
  < app/migrations/20261129-worker-wakeup-notify.sql
```

## Development

```sh
# build images
docker build -t guest-portal:local app
docker build -t guest-portal-admin:local admin
```

Layout:

```
app/            guest portal  (prod/src = production code, public/ = static assets)
app/inte/       portal tests: unit/HTTP, database integration, browser end-to-end (e2e/)
app/docs/       building, SMS providers, translations
admin/          admin UI      (prod/src = production code, inte/ = tests)
deploy/         database initialisation for compose.yaml
```

The production code is TypeScript (`tsc`) and bundled with esbuild into the runtime image.
The runtime stage only runs environment checks; the full test suites live in the `test` stages.
Details on building, testing and updating the images: [app/docs/BUILDING.md](app/docs/BUILDING.md).

## Testing

All tests run in Docker and never reach a production system. Nothing from the test folders is
copied into a runtime image.

| Suite | Command | What it covers |
|---|---|---|
| Portal unit/HTTP | `app/inte/test.sh` | logic, routes, security headers, frontend scripts (no database, no network) |
| Portal database | `app/inte/test-db.sh` | registration, codes, budgets, workers against a test database |
| Admin | `docker build --target test --build-context app_source=app admin` | admin logic, routes, UI scripts, drift checks against the portal |
| Browser end-to-end | `app/inte/e2e/e2e.sh` | portal and admin clicked through in Chromium (desktop and mobile) |

Unit and database tests need a local test configuration:

```sh
cp app/inte/guest-portal.test.env.example app/inte/guest-portal.test.env   # then edit
```

The database suite needs a PostgreSQL test database as described in that file.

Many tests assert the texts of the German translation, so the test configuration uses a German locale
(`DEFAULT_LOCALE=de-CH` in the template); the admin test stage sets `DEFAULT_LANGUAGE=de` itself. The
English reference catalog and the key parity of both catalogs are checked separately.

### Browser end-to-end tests

`app/inte/e2e/e2e.sh` builds both images from the current sources and starts an isolated test
stack in an internal Docker network (no internet): a throw-away database with fictitious guests,
a MikroTik REST double, an SMTP sink, an SMS webhook, Gotify and a TLS proxy that plays the
authenticating reverse proxy. Playwright then clicks through, among others:

- **Portal:** e-mail registration with the code from the mail, wrong code refused, SMS
  registration (code format, AutoFill line, numeric keyboard), reopening goes straight to the code
  entry, provider rejection, QR pairing with a second device (the QR code is read from the admin
  page like a camera would), activation on the router.
- **Admin:** dashboard, tabs, language switch, access control, QR codes, history and details,
  rename, extend, 30-day approval and rejection, revocation including removal on the router by the
  portal worker, superadmin router tab.

Every test fails on a browser console error, an uncaught exception or a CSP violation.

```sh
app/inte/e2e/e2e.sh                     # everything (about 2 minutes)
app/inte/e2e/e2e.sh --project=desktop   # extra arguments go to "playwright test"
app/inte/e2e/e2e.sh -g "SMS"            # only tests whose title matches
```

Needs Docker with Compose v2 and `openssl`; the first run downloads the Playwright runner
(about 1 GB). The report, and screenshots and traces of failed tests, end up in
`app/inte/e2e/results/`. How the stack works and how to add tests:
[app/inte/e2e/README.md](app/inte/e2e/README.md).

## Security

See [SECURITY.md](SECURITY.md) for how to report vulnerabilities.

## License

[MIT](LICENSE)


## Architecture: guest portal with optional administration

The source copies in `app` and `admin` are intentional. Both production images must be buildable from their own folder alone. Only tests may pull in sources from the other service. Apply shared changes to both copies. The comparison tests check five modules, including the intended database identity of each service.

The guest portal does not need the administration. The `admin` profile adds it. On a normal start Compose makes the administration wait for a healthy portal. This is not a permanent runtime dependency: manual single starts outside Compose, or with `--no-deps`, bypass the start order. A failure of the administration must never stop the portal.

Run before every release, from the project root: `python3 deploy/check-isolation.py --images` (Python 3, Node 22+, Docker with Compose). Without `--images` it only compares sources, checks the Dockerfile rules and validates both Compose models with test values. With `--images` it additionally builds the images separately and inspects the runtime images without network access. The check covers known admin secrets and code characteristics, not arbitrary new variable names. Always add new credentials to the test and to the environment separation as well. Never put real secrets into build contexts.

The standalone stack uses separate runtime roles. Start guests with `docker compose up -d guest-portal`; add administration with `docker compose --profile admin up -d` after configuring authentication.

## PostgreSQL: creating additional databases safely (A+)

Both services read their own identity, elevated privileges and CONNECT on other databases that are open for connections, at startup and every 60 seconds afterwards. CONNECT through PUBLIC counts too, even if `pg_hba.conf` blocks the access. On a violation the start is refused; during operation a warning is logged without automatic intervention. Keep the HBA restrictions. The check does not inspect HBA rules.

Work as a DBA with CREATE DATABASE and suitable ownership rights, never as the portal role. Example from the project folder for the standard Compose instance with an existing separate role `example_owner`:

```sh
docker compose exec -T db psql -X -U postgres -d postgres -v dbname=exampledb -v owner=example_owner -f - < deploy/postgres/create-isolated.sql
```

For external clusters, run `psql` directly against the right cluster. Names: lowercase ASCII letters, digits and underscores, starting with a letter, at most 63 characters. The script creates the database closed, removes PUBLIC privileges, checks both runtime roles and only then opens it. If it fails after CREATE, the database may stay closed: check as a DBA, do not open it blindly. Explicitly grant CONNECT to any further application roles that need it.

Existing foreign database: identify the legitimate users first and give them CONNECT explicitly. As a DBA, for example run `REVOKE CONNECT ON DATABASE exampledb FROM PUBLIC;` and also check direct grants and inherited privileges. Make no blanket changes to databases that belong to others. Check from `guest_portal`: `SELECT rolname, has_database_privilege(oid,'exampledb','CONNECT') FROM pg_roles WHERE rolname IN ('guest_portal_app_runtime','guest_portal_admin_runtime');` Both results must be false. Then restart the stopped services.

Graylog: ingest both container logs as JSON and extract `event` as a field. Set up the search `event:(portal_boundary_violation OR portal_boundary_check_failed)` as an event definition (every minute, last two minutes, at least one hit, notification with throttling). For violations, `role`, `foreign_databases` and `startup` carry the context. For check failures, verify the database connection and the logs. Never log credentials; database names may be internal. The alert must be enabled separately in each Graylog instance.

## Public release 5.9

Run from the root on a dedicated Docker builder (Bash, Node, Python 3, OpenSSL, Compose and BuildKit): `bash deploy/release-public.sh /path/to/public-checkout`. The private wrapper also compares runtime sources, database bootstrap, browser tests and package metadata excluding root versions. Local tags guest-portal:5.9 and guest-portal-admin:5.9 are assigned only after isolation checks, unit suites and PostgreSQL 19 desktop/mobile tests of the exact images. Existing tags block a rerun. Review expected counts before changing tests. Public Compose uses prebuilt local images only. Independent folder builds are for development, not release. No push or deployment. Protect publishing credentials separately. QA reports and source snapshots are retained in the printed QA directory; remove after review.
