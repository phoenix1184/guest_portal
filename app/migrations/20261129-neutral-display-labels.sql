-- Language-neutral display labels in the database.
--
-- qr_access_tokens.display_label and the view guest_portal_admin.unified_history used to carry
-- German texts ('QR Tagesgast', 'Feriengast', ...). They were never shown as is: portal and admin
-- translate by access type from their catalogs. From now on the database only stores neutral
-- identifiers ('qr_day', 'qr_holiday'; 'day', 'holiday' in the view).
-- Already contained in app/init_guest_portal.sql for new installations.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = '';

UPDATE public.qr_access_tokens
   SET display_label = CASE access_type WHEN 'holiday' THEN 'qr_holiday' ELSE 'qr_day' END
 WHERE display_label IS DISTINCT FROM CASE access_type WHEN 'holiday' THEN 'qr_holiday' ELSE 'qr_day' END;

CREATE OR REPLACE FUNCTION guest_portal_admin.issue_qr_access_token(p_access_type text, p_token_ttl_minutes integer) RETURNS TABLE(token_id integer, access_type text, access_duration_hours integer, display_label text, raw_token text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'guest_portal_admin'
    AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_raw_token text;
  v_token_hash text;
  v_duration_hours integer;
  v_display_label text;
  v_expires_at timestamptz;
  v_token_id integer;
BEGIN
  IF p_access_type NOT IN ('day', 'holiday') THEN
    RAISE EXCEPTION 'Unsupported QR access type.';
  END IF;

  IF p_token_ttl_minutes < 1
    OR p_token_ttl_minutes > 1440 THEN
    RAISE EXCEPTION 'Invalid QR token TTL.';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('guest-portal:qr-access-type:' || p_access_type)
  );

  UPDATE public.qr_pairing_sessions AS pairing_session
  SET
    status = 'expired',
    updated_at = v_now
  WHERE
    pairing_session.status = 'pending'
    AND pairing_session.expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET
    status = 'expired',
    updated_at = v_now
  WHERE
    access_token.status = 'available'
    AND access_token.access_type = p_access_type
    AND access_token.expires_at <= v_now;

  UPDATE public.qr_pairing_sessions AS pairing_session
  SET
    status = 'expired',
    updated_at = v_now
  FROM public.qr_access_tokens AS access_token
  WHERE
    pairing_session.qr_access_token_id = access_token.id
    AND pairing_session.status = 'pending'
    AND access_token.status = 'reserved'
    AND access_token.access_type = p_access_type
    AND access_token.reservation_expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET
    status = 'expired',
    updated_at = v_now
  WHERE
    access_token.status = 'reserved'
    AND access_token.access_type = p_access_type
    AND access_token.reservation_expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET
    status = 'revoked',
    updated_at = v_now
  WHERE
    access_token.access_type = p_access_type
    AND access_token.status = 'available';

  v_raw_token := translate(
    encode(gen_random_bytes(32), 'base64'),
    '+/',
    '-_'
  );
  v_raw_token := replace(v_raw_token, '=', '');

  v_token_hash := encode(
    digest(v_raw_token, 'sha256'),
    'hex'
  );

  v_duration_hours := CASE p_access_type
    WHEN 'holiday' THEN 720
    ELSE 24
  END;

  v_display_label := CASE p_access_type
    WHEN 'holiday' THEN 'qr_holiday'
    ELSE 'qr_day'
  END;

  v_expires_at :=
    v_now + make_interval(mins => p_token_ttl_minutes);

  INSERT INTO public.qr_access_tokens (
    token_hash,
    access_type,
    access_duration_hours,
    status,
    display_label,
    expires_at,
    updated_at
  )
  VALUES (
    v_token_hash,
    p_access_type,
    v_duration_hours,
    'available',
    v_display_label,
    v_expires_at,
    v_now
  )
  RETURNING id INTO v_token_id;

  RETURN QUERY
  SELECT
    v_token_id,
    p_access_type,
    v_duration_hours,
    v_display_label,
    v_raw_token,
    v_expires_at;
END;
$$;

CREATE OR REPLACE FUNCTION guest_portal_admin.issue_qr_access_token(p_access_type text, p_token_ttl_minutes integer, p_host_guest_name text) RETURNS TABLE(token_id integer, access_type text, access_duration_hours integer, display_label text, host_guest_name text, raw_token text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'guest_portal_admin'
    AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_raw_token text;
  v_token_hash text;
  v_duration_hours integer;
  v_display_label text;
  v_expires_at timestamptz;
  v_token_id integer;
  v_host_guest_name text := NULLIF(btrim(p_host_guest_name), '');
BEGIN
  IF p_access_type NOT IN ('day', 'holiday') THEN
    RAISE EXCEPTION 'Unsupported QR access type.';
  END IF;

  IF p_token_ttl_minutes < 1 OR p_token_ttl_minutes > 1440 THEN
    RAISE EXCEPTION 'Invalid QR token TTL.';
  END IF;

  IF v_host_guest_name IS NOT NULL
     AND char_length(v_host_guest_name) > 80 THEN
    RAISE EXCEPTION 'Host guest name must not exceed 80 characters.';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('guest-portal:qr-access-type:' || p_access_type)
  );

  UPDATE public.qr_pairing_sessions AS pairing_session
  SET status = 'expired', updated_at = v_now
  WHERE pairing_session.status = 'pending'
    AND pairing_session.expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET status = 'expired', updated_at = v_now
  WHERE access_token.status = 'available'
    AND access_token.access_type = p_access_type
    AND access_token.expires_at <= v_now;

  UPDATE public.qr_pairing_sessions AS pairing_session
  SET status = 'expired', updated_at = v_now
  FROM public.qr_access_tokens AS access_token
  WHERE pairing_session.qr_access_token_id = access_token.id
    AND pairing_session.status = 'pending'
    AND access_token.status = 'reserved'
    AND access_token.access_type = p_access_type
    AND access_token.reservation_expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET status = 'expired', updated_at = v_now
  WHERE access_token.status = 'reserved'
    AND access_token.access_type = p_access_type
    AND access_token.reservation_expires_at <= v_now;

  UPDATE public.qr_access_tokens AS access_token
  SET status = 'revoked', updated_at = v_now
  WHERE access_token.access_type = p_access_type
    AND access_token.status = 'available';

  v_raw_token := replace(
    translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'),
    '=',
    ''
  );

  v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');

  v_duration_hours := CASE p_access_type
    WHEN 'holiday' THEN 720
    ELSE 24
  END;

  v_display_label := CASE p_access_type
    WHEN 'holiday' THEN 'qr_holiday'
    ELSE 'qr_day'
  END;

  v_expires_at := v_now + make_interval(mins => p_token_ttl_minutes);

  INSERT INTO public.qr_access_tokens (
    token_hash,
    access_type,
    access_duration_hours,
    status,
    display_label,
    host_guest_name,
    expires_at,
    updated_at
  )
  VALUES (
    v_token_hash,
    p_access_type,
    v_duration_hours,
    'available',
    v_display_label,
    v_host_guest_name,
    v_expires_at,
    v_now
  )
  RETURNING id INTO v_token_id;

  RETURN QUERY
  SELECT
    v_token_id,
    p_access_type,
    v_duration_hours,
    v_display_label,
    v_host_guest_name,
    v_raw_token,
    v_expires_at;
END;
$$;

CREATE OR REPLACE VIEW guest_portal_admin.unified_history WITH (security_barrier='true') AS
 SELECT ('qr-'::text || q.token_id) AS history_id,
    q.token_id,
    q.claimed_registration_id AS registration_id,
    'qr'::text AS registration_method,
    r.email,
    r.phone,
    q.access_type,
    q.access_duration_hours,
    q.display_label,
    q.token_status,
    q.token_created_at AS created_at,
    q.token_expires_at AS expires_at,
    q.reserved_at,
    q.reservation_expires_at,
    q.consumed_at,
    q.failed_at,
    q.replacement_token_id,
    q.pairing_session_id,
    q.pairing_session_status,
    q.pairing_created_at,
    q.pairing_expires_at,
    q.attempt_count,
    q.max_attempts,
    q.claimed_at,
    q.pairing_failed_at,
    q.claimed_client_mac,
    q.claimed_client_ip,
    q.claimed_registration_id,
    q.claimed_device_id,
    r.full_name,
    q.host_guest_name
   FROM (guest_portal_admin.qr_lifecycle q
     LEFT JOIN public.registrations r ON ((r.id = q.claimed_registration_id)))
UNION ALL
 SELECT ('reg-'::text || r.id) AS history_id,
    NULL::integer AS token_id,
    r.id AS registration_id,
    COALESCE(r.registration_method, 'email'::text) AS registration_method,
    r.email,
    r.phone,
        CASE
            WHEN r.is_holiday_guest THEN 'holiday'::text
            ELSE 'day'::text
        END AS access_type,
    r.access_duration_hours,
        CASE
            WHEN r.is_holiday_guest THEN 'holiday'::text
            ELSE 'day'::text
        END AS display_label,
        CASE
            WHEN (r.status = 'cancelled'::text) THEN 'revoked'::text
            WHEN (COALESCE(r.expires_at, (r.verified_at + ((r.access_duration_hours || ' hours'::text))::interval)) <= now()) THEN 'expired'::text
            WHEN ((r.status = 'verified'::text) OR (r.verified_at IS NOT NULL)) THEN 'consumed'::text
            ELSE r.status
        END AS token_status,
    r.created_at,
    COALESCE(r.expires_at, (r.verified_at + ((r.access_duration_hours || ' hours'::text))::interval)) AS expires_at,
    NULL::timestamp with time zone AS reserved_at,
    NULL::timestamp with time zone AS reservation_expires_at,
    r.verified_at AS consumed_at,
    NULL::timestamp with time zone AS failed_at,
    NULL::integer AS replacement_token_id,
    NULL::integer AS pairing_session_id,
    NULL::text AS pairing_session_status,
    NULL::timestamp with time zone AS pairing_created_at,
    NULL::timestamp with time zone AS pairing_expires_at,
    NULL::integer AS attempt_count,
    NULL::integer AS max_attempts,
    r.verified_at AS claimed_at,
    NULL::timestamp with time zone AS pairing_failed_at,
    COALESCE(d.client_mac, r.client_mac) AS claimed_client_mac,
    d.last_ip AS claimed_client_ip,
    r.id AS claimed_registration_id,
    d.id AS claimed_device_id,
    r.full_name,
    NULL::text AS host_guest_name
   FROM (public.registrations r
     LEFT JOIN public.registration_devices d ON ((d.registration_id = r.id)))
  WHERE ((r.registration_method <> 'qr'::text) OR (r.registration_method IS NULL));

COMMIT;
