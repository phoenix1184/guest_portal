# HTTP API

Two services expose HTTP endpoints: the **portal** (guests, public) and the **admin** service
(behind an authenticating reverse proxy). All bodies are JSON unless noted. Error answers have the
form `{ "status": "error", "message": "…" }`, sometimes with a machine-readable `reason`.

Common rules of the portal:

- Every route is rate limited (60 requests per minute and client by default) on top of the
  per-feature budgets listed below. Limit answers are `429` with a `Retry-After` header.
- `clientMac` is the MAC address the MikroTik Hotspot passes in `?mac=…`. Before anything is sent
  or activated the portal checks on the router that the caller's IP and this MAC belong to the same
  hotspot host entry inside `GUEST_NETWORK_CIDR`. A mismatch gives `403 device_not_authorized`; an
  unreachable router gives `503`.
- Inputs are normalised (e-mail lower-cased and trimmed, MAC upper-cased). Unknown fields are ignored.

## Portal: e-mail registration

The browser UI performs these calls in order. Guests can also open the confirmation link from the mail instead of step 2.

### `POST /register`
Start an e-mail registration and send the confirmation mail (6-character code + link).

| Field | Type | Notes |
|---|---|---|
| `email` | string | required, max 320 characters |
| `clientMac` | string | required |
| `fullName` | string | optional |
| `phone` | string | optional |
| `isHolidayGuest` | boolean | optional, requests 30 days (needs admin approval) |

Answers:

| Status | Meaning |
|---|---|
| `201` | `{ status: "ok", delivery: "accepted", registrationId, deviceId, … }` mail accepted by the SMTP server |
| `202` | same, `delivery: "uncertain"`: the SMTP outcome is unknown, the guest may still receive the mail |
| `400` | invalid input, missing e-mail or MAC |
| `403` / `503` | device check failed / router unreachable |
| `409` | the request is no longer active, the guest already has active access, or the device limit is reached |
| `429` | send budget used up (per address, device and globally: `EMAIL_SEND_MAX_PER_HOUR`, `EMAIL_SEND_MAX_PER_DAY`) |
| `502` | the mail could not be sent |

A new request for a device replaces its still unconfirmed earlier request.

### `POST /verify-email-otp`
Confirm the code and activate the device.

Body: `registrationId` (integer), `deviceId` (integer), `email`, `code` (as mailed, `EMAIL_OTP_LENGTH` characters), `clientMac`. All required.

| Status | Meaning |
|---|---|
| `200` | `{ status: "ok", registrationId, deviceId, requestType, registrationStatus: "verified", connection }` access is active |
| `400` | invalid input |
| `403` / `503` | device not authorised / temporarily unavailable |
| `409` | wrong or expired code (`reason: "verification_rejected"`) or `device_limit_reached` |
| `429` | too many attempts for this code, `Retry-After` set |
| `502` | the code was right but the router activation failed (`retryable: true`) |

A code is valid for `OTP_TTL_MINUTES` (default 10) and has a limited number of attempts.

### `GET|HEAD|POST /email/verify?token=…` and `/email/connect?token=…`
Links in the confirmation mail. `token` is the 43-character URL-safe token.

- `GET` shows a page with a button; opening the link alone changes nothing (mail scanners cannot confirm by accident).
- `POST` (the button, `text/plain` or `application/json`, same-origin `Origin` header required) confirms the address (`/email/verify`) or activates the device (`/email/connect`).
- Answers are HTML pages: `400` invalid/missing token, `403` wrong origin, `415` wrong content type, `503` temporary failure.

### `GET /portal-state?mac=<MAC>`
What does the portal know about this device? Used when a guest reopens the portal.

`status` is one of `verified` (access active, with `endsAt`), `activation_pending`, `otp_pending` (e-mail code waiting, with `otpExpiresAt`), `sms_pending` (with masked `phoneHint`), `expired`, `none`. `400` without a valid MAC, `403` if the device check fails.

### `POST /portal-resume`
Body `{ "clientMac": "…" }`, `Content-Type: application/json`, same-origin `Origin` header. Activates a device that is already confirmed (for example after the guest returned from the mail link). Answers with the activation result (`status`, `connection`) or an error; `400` without a MAC, `415` for another content type, `403` for a foreign origin or a failed device check.

## Portal: SMS (only with `SMS_ENABLED=true`; the routes do not exist otherwise and answer `404`)

- `POST /sms/register` – body `phone`, `clientMac`, optional `fullName`, `isHolidayGuest`. Sends a numeric code. Answer contains `challengeId`, `codeLength`, `expiresAt`.
- `POST /sms/verify` – body `challengeId`, `phone`, `clientMac`, `code`. Activates the device on success.

Errors use the same fields as above (`429` with `Retry-After`, `403`, `409`, `502`, `503`). See [SMS_PROVIDERS.md](SMS_PROVIDERS.md).

## Portal: QR code (only with `QR_ENABLED=true`, otherwise `503`)

- `GET /qr/<token>` – page opened by scanning the QR code. Reserves nothing.
- `POST /qr/<token>/reserve` – the button on that page; reserves the code and shows a pairing code.
- `POST /qr/pair` – body `pairingCode`, `clientMac`; sent from the device in the guest WLAN. Answers `200` (access active), `202` with `status: "activation_pending"` (`retryable: true`, repeat the call), `400` with a generic "not available" message for any invalid code, `429`, `503`.

## Portal: infrastructure

| Route | Purpose |
|---|---|
| `GET /health`, `GET /healthz` | liveness, `{ "status": "ok" }` |
| `GET /db-health` | database reachable (`select 1`); `500` if not. Reveals nothing else |
| `GET /capport/api` | RFC 8908 captive portal API (DHCP option 114): tells the device whether it still needs the portal |
| `GET /portal-runtime-config.js`, `/portal.css`, `/branding/<asset>`, `/` | the page itself |

Keep `/db-health` and the admin service off the public internet if you do not need them there.

## Admin read API (for AI / MCP clients)

Read-only, `GET` only, disabled until a token is configured.

Setup: put a random token (at least 32 characters) into a secret file and set
`ADMIN_READ_TOKEN_FILE` (or `ADMIN_READ_TOKEN`) on the admin service. Send `Authorization: Bearer <token>`.
These routes are **not** protected by the reverse-proxy login: the token is the only credential.
Keep it in a secret store, rotate it by replacing the file and recreating the container, and do not
expose the admin service to untrusted networks. Without a token the routes do not exist (`404`);
a missing or wrong token gives `401`. Every query runs in a read-only transaction with a 5 s limit.

E-mail addresses and phone numbers are masked (`m***@e***.ch`, `+41*******67`); MAC and IP
addresses and names are returned in full.

| Route | Answer |
|---|---|
| `/api/read/guests?active=true&status=&limit=50&offset=0` | guests with method (`email`, `sms`, `qr`), status, expiry, QR label, devices (MAC, IP); `active=true` = access currently valid |
| `/api/read/guests/<id>` | one guest plus hotspot logins, the last 50 audit events and access operations |
| `/api/read/devices?mac=AA:BB:CC:DD:EE:FF&limit=100` | devices with their guest; `mac` optional |
| `/api/read/status` | counters: registrations by status, active logins and guests, open operations, QR tokens |
| `/api/read/config` | harmless admin settings (language, QR validity, SSID); no secrets |
| `/api/read/events?hours=24&limit=100` | audit events without metadata (max 720 hours, 500 rows) |

Example:

```bash
curl -s -H "Authorization: Bearer $(cat read_token)" "http://admin:3000/api/read/guests?active=true"
```

## Admin UI endpoints

The admin UI's own `/api/…` routes (history, extension, reactivation, revocation, router tools)
serve the browser UI only. They require the proxy login, a same-origin `Origin` header and
`Content-Type: application/json` for every write, and are not a stable interface.
