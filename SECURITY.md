# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's
"Report a vulnerability" (private security advisory) on this repository instead.
Include steps to reproduce and the affected version or commit.

## Hardening built in

- The application refuses to start with a database role that has elevated privileges
  or access to other databases.
- Runtime images contain no package manager and no build tools and run as a non-root user.
- Router credentials of guests are stored encrypted (`HOTSPOT_CREDENTIAL_ENCRYPTION_KEY`).
- The admin UI requires local login or a trusted authenticating proxy.

## Operator checklist

- Terminate TLS in a reverse proxy; never expose the containers directly.
- Keep the admin UI on localhost and behind HTTPS with authentication enabled.
- Use long random values for all passwords and keys; prefer `<NAME>_FILE` secrets.
- Restrict the MikroTik API user to the permissions the portal needs and verify the
  router certificate (`MIKROTIK_VERIFY_TLS=true`, `MIKROTIK_CA_FILE`).
- Back up the database volume.
