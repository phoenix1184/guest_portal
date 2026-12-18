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

You need a Linux host with Docker (Compose v2) and `openssl`, a reachable MikroTik router (REST API), an SMTP
account, and a TLS reverse proxy in front of the portal. There is no pre-built registry image: the setup script
builds the images from this repository on your host.

**1. Get the code**

```sh
git clone <this repository> guest-portal && cd guest-portal
```

**2. Run the setup script**

```sh
bash deploy/setup.sh                                      # portal + database
bash deploy/setup.sh --admin https://admin.example.com    # + admin UI with local login
```

The script creates `.env` (random database passwords, encryption key and admin password, file mode 600), asks
for URL, guest Wi-Fi name and network, SMTP and router, builds the images, starts the containers and waits until
all are healthy. On the first start the database creates its roles, schema and grants by itself. Re-running the
script is safe: existing values are kept. For unattended use export the values first
(for example `PUBLIC_BASE_URL=... SMTP_HOST=... bash deploy/setup.sh`); missing values are listed.

**3. Check and publish**

```sh
docker compose ps                          # all services "healthy"
curl -s http://127.0.0.1:3000/healthz      # portal
curl -s http://127.0.0.1:3001/readyz       # admin: 200 only while the portal's heartbeat is fresh
```

The portal listens on `127.0.0.1:3000`, the admin UI on `127.0.0.1:3001`. Point your TLS reverse proxy at these
ports (portal public, admin internal only). The generated admin login is in `.env` (`ADMIN_LOGIN_USER`,
`ADMIN_LOGIN_PASSWORD`).

**Update later:** `git pull && docker compose build && bash deploy/migrate.sh && docker compose up -d`
(see "Updating an existing installation" below). **Back up:** [deploy/postgres/BACKUP_RESTORE.md](deploy/postgres/BACKUP_RESTORE.md).

Manual alternative:

```sh
git clone <this repository> guest-portal && cd guest-portal
cp .env.example .env
# edit .env: URLs, SMTP, MikroTik, passwords
# generate the encryption key:
openssl rand -hex 32        # -> HOTSPOT_CREDENTIAL_ENCRYPTION_KEY

# Load the release images locally or run bash deploy/release.sh first.
docker compose up -d                  # database + guest portal
docker compose --profile admin up -d  # + admin UI (optional)
```

The portal listens on `127.0.0.1:3000`, the admin UI on `127.0.0.1:3001`. Point your reverse proxy
at these ports. Check `docker compose ps`: all services should become `healthy`.

## Other install paths

**Docker is not installed yet.** Install Docker Engine and the Compose plugin for your distribution (official guide:
<https://docs.docker.com/engine/install/>; the convenience script from <https://get.docker.com> works on most
distributions, read it before running it). Check with `docker version` and `docker compose version`. The Compose
route was tested with Docker 29 and Compose 5; Compose v2 is required, the external-database override needs
Compose 2.24 or newer.

**Use an existing PostgreSQL server instead of the bundled one.** Any PostgreSQL server works (superuser login,
`pgcrypto` from the contrib package, `psql` on the machine where you run the script):

```sh
bash deploy/setup.sh --external-db db.example.org:5432            # dedicated server
bash deploy/setup.sh --external-db db.example.org:5432 --revoke-public-connect   # shared server, read below
```

The script generates the passwords, creates the roles, database, schema and grants on that server
(`deploy/postgres/provision.sh`), writes `COMPOSE_FILE=compose.yaml:compose.external-db.yaml` into `.env` and
starts only portal and admin. Add the `pg_hba.conf` lines it prints. The portal refuses to start if its role can
connect to any other database, also through `PUBLIC`. On a shared server the script therefore stops and lists
such databases; `--revoke-public-connect` removes `PUBLIC`'s CONNECT there, which locks out other applications'
roles that are neither owner nor explicitly granted. Prefer a dedicated server. TLS to the database is not set up
by these scripts.

**Without Docker Compose:** plain `docker run` commands in [deploy/DOCKER_RUN.md](deploy/DOCKER_RUN.md)
(images, networks, database, portal, admin, update, removal).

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

### Health and readiness

| Service | Endpoint | Meaning |
|---|---|---|
| Portal | `GET /healthz` | Process is up and the database answers (`SELECT 1`). Used by the Docker healthcheck. |
| Admin | `GET /healthz` | Same for the admin service. Used by the Docker healthcheck. |
| Admin | `GET /readyz` | `200` only while the **portal heartbeat** is fresh, otherwise `503` with `{"status":"not_ready","portal":"stale"\|"unknown"}`. For monitoring. |

**Portal heartbeat.** The portal writes the current time into the single row of `public.portal_heartbeat` every
15 seconds. The admin's `/readyz` reads that row; it counts as fresh for 60 seconds. This shows that the portal
process is really running, not just that its database is reachable. If the heartbeat cannot be written, the portal logs
`guest_portal_heartbeat_failed` once per outage and keeps serving guests. `/readyz` needs no login and returns no
details beyond `ok`, `stale` or `unknown`.

`/readyz` is deliberately **not** used as a Docker healthcheck: a reverse proxy such as Traefik only routes to
healthy containers, so the admin would disappear exactly when you need it to investigate a portal problem. Point your
monitoring at `/readyz` instead (internal network only, port 3001 in the default setup).

Existing installations: `bash deploy/migrate.sh` creates the table (`20261218-portal-heartbeat.sql`). Until it
exists `/readyz` answers `503` with `portal: unknown`; guests are not affected.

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

Additional databases on the same cluster and the startup isolation check: [app/docs/DATABASE_ISOLATION.md](app/docs/DATABASE_ISOLATION.md).

Fresh installs require three distinct random passwords in `.env` (run `openssl rand -hex 32` separately for each): `POSTGRES_SUPERUSER_PASSWORD` for bootstrap, `GUEST_PORTAL_DB_PASSWORD` for `guest_portal_app_runtime`, and `ADMIN_DB_PASSWORD` for `guest_portal_admin_runtime`. Both roles are provisioned even if the optional admin service is disabled. Neither service receives the other password or the superuser password.

The dedicated PostgreSQL cluster uses a NOLOGIN owner (`guest_portal_admin`). See `deploy/postgres/initdb/10-guest-portal.sh` and `runtime-grants.inc` for schema setup, per-service privileges and connection restrictions. Runtime logins only accept TCP with SCRAM to `guest_portal`. Keep this cluster dedicated: adding a database with PUBLIC CONNECT will fail the service startup checks even though pg_hba blocks access.

Existing volumes are NOT migrated by Compose. Back up first and retain the old images and configuration until the roles, grants, passwords and connection policies have been migrated and verified separately. Never delete an existing volume to trigger initialization. Do not run this bootstrap on a shared server. Changing `.env` alone does not rotate existing passwords.

The bootstrap runs once, in a single transaction (`psql -1`). If it fails, nothing is left behind and the database container stops; fix the cause and start again with an empty volume (`docker compose down -v`, fresh installation only, never on a volume with data).

Backup and restore: [deploy/postgres/BACKUP_RESTORE.md](deploy/postgres/BACKUP_RESTORE.md) (`pg_dump -Fc`, data-only restore into a freshly bootstrapped instance).

**Updating an existing installation:** after pulling and rebuilding, apply new schema migrations
(`app/migrations/`, in file-name order, each exactly once; applied files are recorded in
`guest_portal_admin.schema_migrations`), then restart:

```sh
bash deploy/migrate.sh && docker compose up -d
```

The first run treats all migrations that exist at that moment as already applied (new installations contain them
in `app/init_guest_portal.sql`). Installations older than 5.9 must apply the older files by hand first, as role
`guest_portal_admin` (`psql -c "SET ROLE guest_portal_admin" -f <file>`).

## Development

Architecture and the source-copy rule: [app/docs/ARCHITECTURE.md](app/docs/ARCHITECTURE.md). Release procedure: [app/docs/BUILDING.md](app/docs/BUILDING.md#public-release-5911).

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
