# Day-guest QR codes in Home Assistant

The admin service supports server-side issuance through `POST /api/ha/qr/issue`. The `tagesgast_qr` component and dashboard card are separate Home Assistant prerequisites. The legacy display URL is not supported.

## Server-side issuance

Configure the admin service to read a dedicated secret (64 lowercase hexadecimal characters) via `HA_QR_ISSUE_TOKEN_FILE`. Store the same value only on the Home Assistant backend in `/config/.tagesgast/issuer`. Restrict both files to their service accounts. Keep the endpoint private and the admin UI behind its normal authentication.

The component checks the active Home Assistant account on each request. It sends an HTTPS POST with `Authorization: Bearer <issuance-secret>` and no body, query string, Origin or Sec-Fetch-Mode. HTTP 200 returns `qrSvgBase64` and `expiresAt`. Show only the image and expiry on the dashboard. Never log the payload or credentials. Remove old iframe links, disable the old display credential and verify that saved links no longer work.

## Moving to a dedicated tablet account

1. Create an active non-admin Home Assistant account. Copy its internal user ID from user management, not its name or a session ID.
2. Replace the single line in `/config/.tagesgast/allowed_user_id` with that ID. Preserve the Home Assistant file owner and mode 0600. Do not edit `issuer`. The permission follows the account across devices, IP addresses and sessions. `tablet_session_id` is obsolete.
3. Sign in on the tablet and request a day-guest QR. Confirm the previous account is denied. No restart is required. Previously issued codes are not revoked by this change.
4. To roll back, restore the previous user ID and repeat both checks.
