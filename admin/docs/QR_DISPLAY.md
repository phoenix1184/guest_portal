# Day-guest QR codes in Home Assistant

Check your admin build first. The server-side workflow requires `POST /api/ha/qr/issue` and `HA_QR_ISSUE_TOKEN_FILE`. Builds with only `registerQrDisplay` do not implement this workflow. The `tagesgast_qr` component and dashboard card are separate Home Assistant prerequisites, not installed by the portal image.

## Server-side issuance

Configure the admin service to read a dedicated secret (64 lowercase hexadecimal characters) via `HA_QR_ISSUE_TOKEN_FILE`. Store the same value only on the Home Assistant backend in `/config/.tagesgast/issuer`. Restrict both files to their service accounts. Keep the endpoint private and the admin UI behind its normal authentication.

The component checks the active Home Assistant account on each request. It sends an HTTPS POST with `Authorization: Bearer <issuance-secret>` and no body, query string, Origin or Sec-Fetch-Mode. HTTP 200 returns `qrSvgBase64` and `expiresAt`. Show only the image and expiry on the dashboard. Never log the payload or credentials. Remove old iframe links, disable the old display credential and verify that saved links no longer work.

## Moving to a dedicated tablet account

1. Create an active non-admin Home Assistant account. Copy its internal user ID from user management, not its name or a session ID.
2. Replace the single line in `/config/.tagesgast/allowed_user_id` with that ID. Preserve the Home Assistant file owner and mode 0600. Do not edit `issuer`. The permission follows the account across devices, IP addresses and sessions. `tablet_session_id` is obsolete.
3. Sign in on the tablet and request a day-guest QR. Confirm the previous account is denied. No restart is required. Previously issued codes are not revoked by this change.
4. To roll back, restore the previous user ID and repeat both checks.

## Legacy standalone display only

The following instructions apply ONLY to older builds that register the display page. Do not use this URL in Home Assistant: its path contains a reusable issuance credential. Skip this section on server-only builds.

## How it behaves

- URL: `https://<admin-host>/qr-display/day/<token>`. The token is a secret in the path (at least 32 characters).
  A wrong token gives 404.
- The page shows a dashed placeholder frame with one button. A click issues **one day-guest QR code** and shows it
  with a countdown (`QR_TOKEN_TTL_MINUTES`, default 15). After a scan, expiry or an error the QR disappears and the button returns.
- Day guests only. There is no route to holiday access.
- The page never shows the pairing code, the QR token as text or any guest data. The status endpoint reports only
  `available`, `reserved`, `done` or `ended`.
- The host guest name of the issued QR is fixed to `Homeassistant` and can be renamed in the admin history.
- The page shows the Wi-Fi name from `GUEST_WIFI_SSID` as a hint line, if set.

## Configuration (admin service)

| Variable | Meaning |
|---|---|
| `QR_DISPLAY_TOKEN_FILE` (or `QR_DISPLAY_TOKEN`) | The path secret, at least 32 characters. Enables the routes. Prefer the file form (Docker secret). |
| `QR_DISPLAY_FRAME_ANCESTORS` | Who may embed the page in an iframe (CSP `frame-ancestors`), e.g. `https://kiosk.example.com`. Default `'none'`: the page works standalone but cannot be embedded. |
| `ADMIN_PUBLIC_ORIGIN` | Already required. The issue request must come from this origin (same-origin check). |
| `GUEST_WIFI_SSID` | Optional hint line on the page. |
| `QR_TOKEN_TTL_MINUTES` | Lifetime of an issued QR code (default 15). |

Create a token: `openssl rand -base64 64 | tr -d '/+=\n' | cut -c1-48`. Replacing the secret invalidates the old URL at once.

## Reverse proxy

An iframe cannot sign in, so this path must be reachable **without** the admin authentication, but only this path.
Keep everything else (`/`, `/api/*`) behind your login. Example with Traefik labels on the admin container:

```yaml
- traefik.http.routers.guest-admin-qrdisplay.rule=Host(`guest-admin.example.com`) && PathPrefix(`/qr-display/`)
- traefik.http.routers.guest-admin-qrdisplay.entrypoints=websecure
- traefik.http.routers.guest-admin-qrdisplay.tls=true
- traefik.http.routers.guest-admin-qrdisplay.middlewares=your-ip-allowlist,your-rate-limit   # no auth middleware
- traefik.http.routers.guest-admin-qrdisplay.service=guest-admin-svc
- traefik.http.routers.guest-admin-qrdisplay.priority=200   # must beat the authenticated admin router
```

Recommended: an IP allowlist limited to the display device's network, rate limiting, and no public (internet) entry point.
Anyone who knows the URL can issue day-guest QR codes, so do not share it. The app also rate-limits issuing (6 per minute).
