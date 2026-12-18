# Admin authentication

Keep the admin port private. Terminate HTTPS at the reverse proxy and set
ADMIN_PUBLIC_ORIGIN to the exact external HTTPS origin without a trailing slash.
Do not expose a plain HTTP login, even on the LAN.

## Choose one mode

- ADMIN_AUTH_MODE=trusted-proxy: use an authenticating proxy (e.g. Authentik,
  Authelia or oauth2-proxy). Configure ADMIN_TRUSTED_PROXY_CIDRS narrowly and
  ADMIN_AUTH_USER_HEADER. Strip incoming identity headers and set them only
  after authentication. Missing identity never opens the local login.
- ADMIN_AUTH_MODE=local: one local administrator. An omitted or empty mode
  and legacy none also require the local form. Anonymous access is removed.
  Unknown modes, missing credentials or invalid settings prevent startup.
  Upgrading from an implicit proxy default? Explicitly select trusted-proxy.

## Local setup

Set ADMIN_AUTH_MODE=local and ADMIN_PUBLIC_ORIGIN=https://admin.example.org.
Choose exactly one source for each setting. In .env set ADMIN_LOGIN_USER
and ADMIN_LOGIN_PASSWORD, or prefer these file settings:

    ADMIN_LOGIN_USER_FILE=/run/secrets/admin_user
    ADMIN_LOGIN_PASSWORD_FILE=/run/secrets/admin_password

Mount both files read-only into the admin container only. Example additions
under services.admin in compose.yaml (merge with any existing volumes):

    volumes:
      - ./secrets/admin_user:/run/secrets/admin_user:ro
      - ./secrets/admin_password:/run/secrets/admin_password:ro

Use one line per file, readable by the container user. Username: 1–96 ASCII
letters, digits or . _ @ -. Password: 16–256 characters. Generate a unique
random password with `openssl rand -hex 32` and store it in a password manager.
Never commit secrets. Restrict .env permissions; inline values can be visible
in container inspection. Recreate the admin container after changing settings.

## Verify

Open / in a private window: expect /login, then the dashboard after sign-in.
Abmelden signs out. Sessions use Secure, HttpOnly, SameSite=Strict cookies,
expire after one hour and end on restart. Use a single replica. Five failures
within a minute from one client IP block further attempts from that IP for a minute. Set
ADMIN_TRUSTED_PROXY_CIDRS so the real client IP is used; behind a proxy without it all
clients share the proxy address and therefore one counter.
Besides the per-IP limit there is a budget for all clients together: 30 failed sign-ins within five
minutes from different IPs make every further sign-in wait (HTTP 429, retry after a minute). Clients from the
networks in ADMIN_LOGIN_BUDGET_EXEMPT_CIDRS (comma-separated IPv4/IPv6 CIDRs, for example your management network:
`192.0.2.0/24`) are neither counted nor blocked by this shared budget, so an attacker cannot lock the
administrator out. The per-IP limit still applies to them. The shared budget is counted per process (use one
replica). An invalid entry prevents startup.
Signing out also ends an elevated (Godmode) session of that user.
Keep upstream rate limits and prefer proxy MFA for internet-facing deployments.
Health checks and separately authenticated integrations retain their own rules.
