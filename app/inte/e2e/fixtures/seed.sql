-- E2E fixtures: fictitious guests only (example.test addresses, +41 79 000 00 xx test numbers).
-- Loaded by e2e.sh into the throw-away database of the test stack.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO public.registrations
  (id, email, phone, full_name, status, is_holiday_guest, access_duration_hours, verified_at,
   expires_at, created_at, client_mac, registration_method, holiday_requested_at)
VALUES
  -- active day guest via e-mail
  (9001, 'anna.e2e@example.test', NULL, 'Anna E2E', 'verified', false, 24,
   now() - interval '2 hours', now() + interval '22 hours', now() - interval '2 hours',
   '02:E2:E0:00:00:01', 'email', NULL),
  -- active day guest via SMS
  (9002, NULL, '+41790000001', 'Ben E2E', 'verified', false, 24,
   now() - interval '1 hour', now() + interval '23 hours', now() - interval '1 hour',
   '02:E2:E0:00:00:02', 'sms', NULL),
  -- requested 30 days: still a day guest (is_holiday_guest false) until the admin approves
  (9003, 'clara.e2e@example.test', NULL, 'Clara E2E', 'verified', false, 24,
   now() - interval '30 minutes', now() + interval '23 hours 30 minutes', now() - interval '30 minutes',
   '02:E2:E0:00:00:03', 'email', now() - interval '30 minutes'),
  -- second pending holiday request, only viewed (never decided) by the tests
  (9005, 'emil.e2e@example.test', NULL, 'Emil E2E', 'verified', false, 24,
   now() - interval '20 minutes', now() + interval '23 hours 40 minutes', now() - interval '20 minutes',
   '02:E2:E0:00:00:05', 'email', now() - interval '20 minutes'),
  -- pending 30-day request that the tests reject from the guest detail
  (9006, 'fritz.e2e@example.test', NULL, 'Fritz E2E', 'verified', false, 24,
   now() - interval '10 minutes', now() + interval '23 hours 50 minutes', now() - interval '10 minutes',
   '02:E2:E0:00:00:06', 'email', now() - interval '10 minutes'),
  -- active guest that the tests rename
  (9007, 'gina.e2e@example.test', NULL, 'Gina E2E', 'verified', false, 24,
   now() - interval '5 minutes', now() + interval '23 hours 55 minutes', now() - interval '5 minutes',
   '02:E2:E0:00:00:07', 'email', NULL),
  -- pending guest whose chosen name is a page marker (audit F3): must not break the JSON of the history list
  (9008, 'marker.e2e@example.test', NULL, '<!-- i18n:language-switch -->', 'pending', false, 24,
   NULL, NULL, now() - interval '1 minute',
   '02:E2:E0:00:00:08', 'email', NULL),
  -- expired guest (history only)
  (9004, 'dora.e2e@example.test', NULL, 'Dora E2E', 'verified', false, 24,
   now() - interval '3 days', now() - interval '2 days', now() - interval '3 days',
   '02:E2:E0:00:00:04', 'email', NULL);

INSERT INTO public.registration_devices
  (registration_id, client_mac, status, request_type, requested_at, verified_at, activated_at, last_ip)
VALUES
  (9001, '02:E2:E0:00:00:01', 'active', 'initial', now() - interval '2 hours', now() - interval '2 hours', now() - interval '2 hours', '192.168.10.101'),
  (9002, '02:E2:E0:00:00:02', 'active', 'initial', now() - interval '1 hour', now() - interval '1 hour', now() - interval '1 hour', '192.168.10.102'),
  (9003, '02:E2:E0:00:00:03', 'active', 'initial', now() - interval '30 minutes', now() - interval '30 minutes', now() - interval '30 minutes', '192.168.10.103'),
  (9005, '02:E2:E0:00:00:05', 'active', 'initial', now() - interval '20 minutes', now() - interval '20 minutes', now() - interval '20 minutes', '192.168.10.105'),
  (9006, '02:E2:E0:00:00:06', 'active', 'initial', now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes', '192.168.10.106'),
  (9007, '02:E2:E0:00:00:07', 'active', 'initial', now() - interval '5 minutes', now() - interval '5 minutes', now() - interval '5 minutes', '192.168.10.107'),
  (9004, '02:E2:E0:00:00:04', 'expired', 'initial', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days', '192.168.10.104');

-- Router logins as written by the portal after a successful WLAN activation: only with one of
-- these the admin treats a guest as "active" (extend, revoke, holiday extension).
-- Router naming as in production: user "guest-<registration>-<device>-<8 hex>", id "*<hex>".
INSERT INTO public.hotspot_logins
  (registration_id, mikrotik_username, mikrotik_user_id, profile, login_method, active, starts_at, ends_at, device_id)
SELECT r.id, 'guest-' || r.id || '-' || d.id || '-e2e0' || lpad(to_hex(r.id % 65536), 4, '0'),
       '*E2' || upper(to_hex(r.id)), 'guest', r.registration_method || '_otp',
       r.expires_at > now(), r.verified_at, r.expires_at, d.id
  FROM public.registrations r
  JOIN public.registration_devices d ON d.registration_id = r.id
 WHERE r.id BETWEEN 9001 AND 9007;

SELECT setval(pg_get_serial_sequence('public.registrations', 'id'), 9100);

COMMIT;
