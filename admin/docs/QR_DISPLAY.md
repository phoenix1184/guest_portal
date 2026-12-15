# QR display page (optional)

An optional page of the **admin service** that shows a day-guest QR code on a display device: a wall tablet,
a Home Assistant dashboard, a kiosk screen at reception. A visitor scans it and registers without anyone opening
the admin UI. Nothing here is needed for the portal itself; leave `QR_DISPLAY_TOKEN*` unset and the routes do not exist (404).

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
| `QR_DISPLAY_FRAME_ANCESTORS` | Who may embed the page in an iframe (CSP `frame-ancestors`), e.g. `https://ha.example.com`. Default `'none'`: the page works standalone but cannot be embedded. |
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

## Example: Home Assistant dashboard

Add an iframe card on a popup or view and set `QR_DISPLAY_FRAME_ANCESTORS` to your Home Assistant URL:

```yaml
type: iframe
url: https://guest-admin.example.com/qr-display/day/<token>
grid_options:
  rows: 9
```

Notes:

- In sections views and popups Home Assistant ignores `aspect_ratio`; the height comes from `grid_options.rows`
  (one row is about 56 px plus an 8 px gap, so 9 rows are about 570 px).
- Home Assistant sends its own CSP. If the card stays empty, allow the admin host in `frame-src` of your proxy's
  headers for the Home Assistant host.
- Home Assistant must be opened through the same URL you put in `QR_DISPLAY_FRAME_ANCESTORS`.
- Any other display works the same way: open the URL in a browser or kiosk and keep the page in an iframe or full screen.

## Checks

```sh
T=<token>
curl -s -o /dev/null -w '%{http_code}\n' https://guest-admin.example.com/qr-display/day/$T        # 200
curl -s -o /dev/null -w '%{http_code}\n' https://guest-admin.example.com/qr-display/day/wrong     # 404
curl -s -o /dev/null -w '%{http_code}\n' https://guest-admin.example.com/                         # login redirect
```

Code: `admin/prod/src/admin-prod-src-qr-display.ts`, tests: `admin/inte/qr-display.test.mjs`.
