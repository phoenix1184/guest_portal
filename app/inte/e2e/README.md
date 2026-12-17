# Browser end-to-end tests

Playwright clicks through the guest portal (e-mail, SMS and QR registration, activation and
revocation on the router) and the admin UI in a real Chromium, as desktop and as mobile device,
against an isolated test stack. Test-only: nothing in this folder is copied into an image
(`app/.dockerignore` excludes it).

```sh
app/inte/e2e/e2e.sh                     # all tests (desktop + mobile)
app/inte/e2e/e2e.sh --project=desktop   # extra arguments go to "playwright test"
app/inte/e2e/e2e.sh -g history          # only tests whose title matches
```

Needs Docker with `docker compose` v2 and `openssl`. The first run downloads the Playwright
runner (about 1 GB); later runs reuse the cached image.

Results in `app/inte/e2e/results/{desktop,mobile}/` (ignored by git): `html/index.html` (report), screenshots and
traces of failed tests (`npx playwright show-trace <file>`), and the logs of all services.

## What the stack contains

| Service | Role |
|---|---|
| `db` | throw-away PostgreSQL (tmpfs), initialised like a new installation (`deploy/postgres/initdb`), then `fixtures/seed.sql` |
| `mocks` | TLS proxy for `*.e2e.test` that plays Traefik + Authentik (sets `x-authentik-username: e2e-admin`), a MikroTik RouterOS REST double, an SMS webhook (`+41790009999` is rejected on purpose), Gotify, an SMTP sink and a control API (`/__mock/state`, `/__mock/seed`, `/__mock/reset`) |
| `admin` | the admin image built from the current sources, configured like production (`trusted-proxy`, HTTPS origin) |
| `portal` | the portal image built from the current sources; SMS via `SMS_PROVIDER=webhook` to the mocks, mails to the SMTP sink |
| `runner` | Playwright + Chromium |

All services share one `internal` network (no internet). Passwords and the TLS certificate are
generated per run and deleted afterwards. Nothing connects to the production database, router,
SMTP server or SMS provider.

## Writing tests

- Tests live in `tests/*.spec.mjs` and import `test`/`expect` from `tests/fixtures.mjs`. That
  fixture fails a test on any console error, uncaught exception or CSP violation.
- Each viewport runs in its own fresh stack with separate seed data. Only the viewport-independent HTML comparison is desktop-only.
- Use the data attributes of the UI (`data-history-list`, `data-issue`, ...) as selectors, not texts,
  unless the text itself is what is being tested.
- New fixture rows go into `fixtures/seed.sql` (fictitious data only).

## Database isolation

The test launcher defaults to postgres:19-alpine. Override E2E_POSTGRES_IMAGE and, for older image layouts, E2E_POSTGRES_TARGET (e.g. /var/lib/postgresql/data for PostgreSQL 17). Only the disposable cluster uses the fixture administrator. The portal and administration use separate runtime roles and separate password directories. Before loading fixtures the suite verifies UPDATE on used and expires_at, but not budget_key, for both OTP budget tables.

For existing guest_portal installations missing these grants, a database administrator can apply the following statement once in that database (not needed for fresh installation):

```sql
GRANT UPDATE (used, expires_at) ON public.email_otp_security_budgets, public.sms_otp_security_budgets TO guest_portal_app_runtime;
```
