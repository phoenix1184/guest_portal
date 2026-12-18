\set ON_ERROR_STOP on
-- Apply with psql -1: the caller owns the transaction, so a failing statement leaves nothing behind.
--
-- PostgreSQL database dump
--

\restrict 4OgrvUuwXCzFW0losebJp9LgVCutjBfu4NzsnU8nsnSbakF1SmqHSVyQdDZDcnW

-- Dumped from database version 17.12
-- Dumped by pg_dump version 17.12

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: guest_portal_admin; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA guest_portal_admin;


--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

-- *not* creating schema, since initdb creates it


--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


--
-- Name: issue_qr_access_token(text, integer); Type: FUNCTION; Schema: guest_portal_admin; Owner: -
--

CREATE FUNCTION guest_portal_admin.issue_qr_access_token(p_access_type text, p_token_ttl_minutes integer) RETURNS TABLE(token_id integer, access_type text, access_duration_hours integer, display_label text, raw_token text, expires_at timestamp with time zone)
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


--
-- Name: issue_qr_access_token(text, integer, text); Type: FUNCTION; Schema: guest_portal_admin; Owner: -
--

CREATE FUNCTION guest_portal_admin.issue_qr_access_token(p_access_type text, p_token_ttl_minutes integer, p_host_guest_name text) RETURNS TABLE(token_id integer, access_type text, access_duration_hours integer, display_label text, host_guest_name text, raw_token text, expires_at timestamp with time zone)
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


--
-- Name: guard_router_cleanup_job_transition(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guard_router_cleanup_job_transition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'preview_pending' THEN RAISE EXCEPTION 'Cleanup must start with a preview'; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id,NEW.requested_by,NEW.target_username,NEW.requested_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.requested_by,OLD.target_username,OLD.requested_at) THEN
    RAISE EXCEPTION 'Cleanup identity is immutable';
  END IF;
  IF OLD.plan_json IS NOT NULL AND ROW(NEW.plan_json,NEW.plan_digest,NEW.plan_expires_at)
      IS DISTINCT FROM ROW(OLD.plan_json,OLD.plan_digest,OLD.plan_expires_at) THEN
    RAISE EXCEPTION 'Cleanup preview is immutable';
  END IF;
  IF OLD.confirmed_at IS NOT NULL AND ROW(NEW.confirmed_at,NEW.confirmed_digest)
      IS DISTINCT FROM ROW(OLD.confirmed_at,OLD.confirmed_digest) THEN
    RAISE EXCEPTION 'Cleanup confirmation is immutable';
  END IF;
  IF NOT (
    (OLD.status='preview_pending' AND NEW.status IN ('preview_running','cancelled','expired'))
    OR (OLD.status='preview_running' AND NEW.status IN ('awaiting_confirmation','failed'))
    OR (OLD.status='awaiting_confirmation' AND NEW.status IN ('execution_pending','cancelled','expired'))
    OR (OLD.status='execution_pending' AND NEW.status IN ('executing','cancelled','expired'))
    OR (OLD.status='executing' AND NEW.status IN ('succeeded','needs_review'))
  ) THEN RAISE EXCEPTION 'Cleanup transition refused; execution is never automatically retried'; END IF;
  RETURN NEW;
END
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: qr_access_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.qr_access_tokens (
    id integer NOT NULL,
    token_hash text NOT NULL,
    access_type text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    access_duration_hours integer NOT NULL,
    status text DEFAULT 'available'::text NOT NULL,
    display_label text NOT NULL,
    reserved_at timestamp with time zone,
    reservation_expires_at timestamp with time zone,
    failed_at timestamp with time zone,
    consumed_registration_id integer,
    consumed_device_id integer,
    replacement_token_id integer,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    host_guest_name text,
    CONSTRAINT qr_access_tokens_access_type_check CHECK ((access_type = ANY (ARRAY['day'::text, 'holiday'::text]))),
    CONSTRAINT qr_access_tokens_duration_check CHECK ((access_duration_hours = ANY (ARRAY[24, 720]))),
    CONSTRAINT qr_access_tokens_expires_after_created_check CHECK ((expires_at > created_at)),
    CONSTRAINT qr_access_tokens_host_guest_name_check CHECK (((host_guest_name IS NULL) OR (((char_length(host_guest_name) >= 1) AND (char_length(host_guest_name) <= 80)) AND (host_guest_name = btrim(host_guest_name))))),
    CONSTRAINT qr_access_tokens_replacement_not_self_check CHECK (((replacement_token_id IS NULL) OR (replacement_token_id <> id))),
    CONSTRAINT qr_access_tokens_reservation_window_check CHECK (((reservation_expires_at IS NULL) OR ((reserved_at IS NOT NULL) AND (reservation_expires_at > reserved_at)))),
    CONSTRAINT qr_access_tokens_state_fields_check CHECK ((((status = 'available'::text) AND (reserved_at IS NULL) AND (reservation_expires_at IS NULL) AND (consumed_at IS NULL) AND (failed_at IS NULL) AND (consumed_registration_id IS NULL) AND (consumed_device_id IS NULL)) OR ((status = 'reserved'::text) AND (reserved_at IS NOT NULL) AND (reservation_expires_at IS NOT NULL) AND (consumed_at IS NULL) AND (failed_at IS NULL) AND (consumed_registration_id IS NULL) AND (consumed_device_id IS NULL)) OR ((status = 'consumed'::text) AND (reserved_at IS NOT NULL) AND (reservation_expires_at IS NOT NULL) AND (consumed_at IS NOT NULL) AND (failed_at IS NULL) AND (consumed_registration_id IS NOT NULL) AND (consumed_device_id IS NOT NULL)) OR ((status = 'expired'::text) AND (consumed_at IS NULL) AND (failed_at IS NULL) AND (consumed_registration_id IS NULL) AND (consumed_device_id IS NULL)) OR ((status = 'revoked'::text) AND (consumed_at IS NULL) AND (failed_at IS NULL) AND (consumed_registration_id IS NULL) AND (consumed_device_id IS NULL)) OR ((status = 'failed'::text) AND (failed_at IS NOT NULL) AND (consumed_at IS NULL) AND (consumed_registration_id IS NULL) AND (consumed_device_id IS NULL)))),
    CONSTRAINT qr_access_tokens_status_check CHECK ((status = ANY (ARRAY['available'::text, 'reserved'::text, 'consumed'::text, 'expired'::text, 'revoked'::text, 'failed'::text]))),
    CONSTRAINT qr_access_tokens_type_duration_check CHECK ((((access_type = 'day'::text) AND (access_duration_hours = 24)) OR ((access_type = 'holiday'::text) AND (access_duration_hours = 720))))
);


--
-- Name: qr_pairing_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.qr_pairing_sessions (
    id integer NOT NULL,
    qr_access_token_id integer NOT NULL,
    pairing_code_hash text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 5 NOT NULL,
    claimed_at timestamp with time zone,
    failed_at timestamp with time zone,
    claimed_registration_id integer,
    claimed_device_id integer,
    claimed_client_mac text,
    claimed_client_ip text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT qr_pairing_sessions_attempt_count_check CHECK (((attempt_count >= 0) AND (attempt_count <= max_attempts))),
    CONSTRAINT qr_pairing_sessions_claim_check CHECK ((((status = 'claimed'::text) AND (claimed_at IS NOT NULL) AND (claimed_registration_id IS NOT NULL) AND (claimed_device_id IS NOT NULL) AND (claimed_client_mac IS NOT NULL)) OR (status <> 'claimed'::text))),
    CONSTRAINT qr_pairing_sessions_max_attempts_check CHECK ((max_attempts > 0)),
    CONSTRAINT qr_pairing_sessions_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'claimed'::text, 'expired'::text, 'locked'::text, 'cancelled'::text, 'failed'::text])))
);


--
-- Name: qr_lifecycle; Type: VIEW; Schema: guest_portal_admin; Owner: -
--

CREATE VIEW guest_portal_admin.qr_lifecycle WITH (security_barrier='true') AS
 SELECT token.id AS token_id,
    token.access_type,
    token.access_duration_hours,
    token.display_label,
    token.status AS token_status,
    token.expires_at AS token_expires_at,
    token.reserved_at,
    token.reservation_expires_at,
    token.consumed_at,
    token.failed_at,
    token.replacement_token_id,
    session.id AS pairing_session_id,
    session.status AS pairing_session_status,
    session.expires_at AS pairing_expires_at,
    session.attempt_count,
    session.max_attempts,
    session.claimed_at,
    session.failed_at AS pairing_failed_at,
    session.claimed_client_mac,
    session.claimed_client_ip,
    session.claimed_registration_id,
    session.claimed_device_id,
    token.created_at AS token_created_at,
    session.created_at AS pairing_created_at,
    token.host_guest_name
   FROM (public.qr_access_tokens token
     LEFT JOIN public.qr_pairing_sessions session ON ((session.qr_access_token_id = token.id)));


--
-- Name: registration_devices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.registration_devices (
    id integer NOT NULL,
    registration_id integer NOT NULL,
    client_mac text,
    status text DEFAULT 'pending'::text NOT NULL,
    request_type text DEFAULT 'initial'::text NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    verified_at timestamp with time zone,
    activated_at timestamp with time zone,
    last_ip text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT registration_devices_import_mac_check CHECK (((client_mac IS NOT NULL) OR (request_type = 'router_import'::text))),
    CONSTRAINT registration_devices_request_type_check CHECK ((request_type = ANY (ARRAY['initial'::text, 'additional'::text, 'router_import'::text]))),
    CONSTRAINT registration_devices_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'verified'::text, 'active'::text, 'expired'::text, 'cancelled'::text])))
);


--
-- Name: CONSTRAINT registration_devices_import_mac_check ON registration_devices; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT registration_devices_import_mac_check ON public.registration_devices IS 'Only explicit router imports may have an unknown device MAC; other request types require a MAC.';


--
-- Name: registrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.registrations (
    id integer NOT NULL,
    email text,
    phone text,
    full_name text,
    locale text DEFAULT 'de-CH'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    is_holiday_guest boolean DEFAULT false NOT NULL,
    access_duration_hours integer DEFAULT 24,
    verified_at timestamp with time zone,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    client_mac text,
    registration_method text DEFAULT 'email'::text NOT NULL,
    access_revoked_at timestamp with time zone,
    access_revocation_operation_id uuid,
    holiday_requested_at timestamp with time zone,
    holiday_decision text,
    holiday_decided_at timestamp with time zone,
    holiday_decided_by text,
    CONSTRAINT registrations_access_revocation_pair_check CHECK ((((access_revoked_at IS NULL) AND (access_revocation_operation_id IS NULL)) OR ((access_revoked_at IS NOT NULL) AND (access_revocation_operation_id IS NOT NULL)))),
    CONSTRAINT registrations_holiday_decision_check CHECK ((((holiday_decision IS NULL) AND (holiday_decided_at IS NULL) AND (holiday_decided_by IS NULL)) OR ((holiday_decision = ANY (ARRAY['approved'::text, 'rejected'::text])) AND (holiday_requested_at IS NOT NULL) AND (holiday_decided_at IS NOT NULL) AND (char_length(holiday_decided_by) >= 1) AND (char_length(holiday_decided_by) <= 256) AND (btrim(holiday_decided_by) <> ''::text)))),
    CONSTRAINT registrations_import_duration_check CHECK (((access_duration_hours IS NOT NULL) OR (registration_method = 'router_import'::text)))
);


--
-- Name: CONSTRAINT registrations_import_duration_check ON registrations; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT registrations_import_duration_check ON public.registrations IS 'Only explicit router imports may have an unknown access duration; no default duration is inferred from router uptime.';


--
-- Name: unified_history; Type: VIEW; Schema: guest_portal_admin; Owner: -
--

CREATE VIEW guest_portal_admin.unified_history WITH (security_barrier='true') AS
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


--
-- Name: admin_audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_audit_log (
    id bigint NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    actor_type text NOT NULL,
    actor_id text,
    action text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    result text NOT NULL,
    request_id text,
    metadata_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT admin_audit_log_actor_type_check CHECK ((actor_type = ANY (ARRAY['system'::text, 'authentik_user'::text]))),
    CONSTRAINT admin_audit_log_result_check CHECK ((result = ANY (ARRAY['success'::text, 'failed'::text])))
);


--
-- Name: admin_audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.admin_audit_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.admin_audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: email_otp_security_budgets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_otp_security_budgets (
    budget_key text NOT NULL,
    used integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT email_otp_security_budgets_budget_key_check CHECK ((budget_key ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT email_otp_security_budgets_used_check CHECK ((used > 0))
);


--
-- Name: email_otps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_otps (
    id integer NOT NULL,
    registration_id integer NOT NULL,
    email text NOT NULL,
    code text NOT NULL,
    consumed boolean DEFAULT false NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    verify_token_hash text,
    device_id integer,
    purpose text NOT NULL,
    dispatch_status text DEFAULT 'outcome_unknown'::text NOT NULL,
    accepted_at timestamp with time zone,
    CONSTRAINT email_otp_accepted_check CHECK (((dispatch_status = 'accepted'::text) = (accepted_at IS NOT NULL))),
    CONSTRAINT email_otp_dispatch_check CHECK ((dispatch_status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'outcome_unknown'::text]))),
    CONSTRAINT email_otps_purpose_check CHECK ((purpose = ANY (ARRAY['initial_registration'::text, 'additional_device'::text])))
);


--
-- Name: COLUMN email_otps.dispatch_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.email_otps.dispatch_status IS 'SMTP dispatch outcome, separate from OTP verification. accepted does not prove inbox delivery.';


--
-- Name: email_otps_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.email_otps_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: email_otps_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.email_otps_id_seq OWNED BY public.email_otps.id;


--
-- Name: guest_access_extension_targets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_extension_targets (
    extension_id uuid NOT NULL,
    hotspot_login_id integer NOT NULL,
    device_id integer NOT NULL,
    mikrotik_username text NOT NULL,
    mikrotik_user_id text NOT NULL,
    previous_ends_at timestamp with time zone NOT NULL,
    new_ends_at timestamp with time zone NOT NULL,
    desired_limit_seconds bigint,
    router_confirmed_at timestamp with time zone,
    CONSTRAINT guest_access_extension_targets_check CHECK ((new_ends_at > previous_ends_at)),
    CONSTRAINT guest_access_extension_targets_desired_limit_seconds_check CHECK ((desired_limit_seconds > 0)),
    CONSTRAINT guest_access_extension_targets_device_id_check CHECK ((device_id > 0)),
    CONSTRAINT guest_access_extension_targets_hotspot_login_id_check CHECK ((hotspot_login_id > 0)),
    CONSTRAINT guest_access_extension_targets_mikrotik_user_id_check CHECK (((mikrotik_user_id ~ '^\*[a-fA-F0-9]+$'::text) AND (mikrotik_user_id <> '*0'::text))),
    CONSTRAINT guest_access_extension_targets_mikrotik_username_check CHECK ((btrim(mikrotik_username) <> ''::text))
);


--
-- Name: guest_access_extensions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_extensions (
    id uuid NOT NULL,
    registration_id integer NOT NULL,
    requested_by text NOT NULL,
    idempotency_key uuid NOT NULL,
    duration_hours integer NOT NULL,
    previous_expires_at timestamp with time zone NOT NULL,
    new_expires_at timestamp with time zone NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error_code text,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    kind text DEFAULT 'extend'::text NOT NULL,
    CONSTRAINT guest_access_extensions_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT guest_access_extensions_check CHECK ((new_expires_at = (previous_expires_at + ((duration_hours)::double precision * '01:00:00'::interval)))),
    CONSTRAINT guest_access_extensions_check1 CHECK ((((status = 'succeeded'::text) AND (completed_at IS NOT NULL) AND (last_error_code IS NULL)) OR ((status <> 'succeeded'::text) AND (completed_at IS NULL)))),
    CONSTRAINT guest_access_extensions_duration_hours_check CHECK ((((kind = 'extend'::text) AND (duration_hours = ANY (ARRAY[24, 120, 240, 360, 480, 600, 720]))) OR ((kind = 'holiday_approval'::text) AND (duration_hours >= 1) AND (duration_hours <= 720)))),
    CONSTRAINT guest_access_extensions_kind_check CHECK ((kind = ANY (ARRAY['extend'::text, 'holiday_approval'::text]))),
    CONSTRAINT guest_access_extensions_last_error_code_check CHECK (((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'::text))),
    CONSTRAINT guest_access_extensions_requested_by_check CHECK (((char_length(requested_by) >= 1) AND (char_length(requested_by) <= 256))),
    CONSTRAINT guest_access_extensions_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'retry_pending'::text, 'succeeded'::text, 'needs_review'::text, 'cancelled'::text])))
);


--
-- Name: guest_access_operation_targets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_operation_targets (
    operation_id uuid NOT NULL,
    hotspot_login_id integer NOT NULL,
    device_id integer,
    mikrotik_username text NOT NULL,
    mikrotik_user_id text,
    captured_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT guest_access_operation_targets_device_id_check CHECK (((device_id IS NULL) OR (device_id > 0))),
    CONSTRAINT guest_access_operation_targets_hotspot_login_id_check CHECK ((hotspot_login_id > 0)),
    CONSTRAINT guest_access_operation_targets_mikrotik_username_check CHECK ((btrim(mikrotik_username) <> ''::text))
);


--
-- Name: guest_access_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_operations (
    id uuid NOT NULL,
    registration_id integer NOT NULL,
    operation_type text DEFAULT 'revoke_access'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    idempotency_key text NOT NULL,
    requested_by text NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_until timestamp with time zone,
    claim_token uuid,
    completed_at timestamp with time zone,
    last_error_code text,
    CONSTRAINT guest_access_operations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT guest_access_operations_claim_check CHECK ((((status = 'running'::text) AND (claim_token IS NOT NULL) AND (lease_until IS NOT NULL)) OR ((status <> 'running'::text) AND (claim_token IS NULL) AND (lease_until IS NULL)))),
    CONSTRAINT guest_access_operations_completion_check CHECK ((((status = 'succeeded'::text) AND (completed_at IS NOT NULL) AND (last_error_code IS NULL)) OR ((status <> 'succeeded'::text) AND (completed_at IS NULL)))),
    CONSTRAINT guest_access_operations_idempotency_key_check CHECK ((((char_length(idempotency_key) >= 1) AND (char_length(idempotency_key) <= 128)) AND (btrim(idempotency_key) <> ''::text))),
    CONSTRAINT guest_access_operations_last_error_code_check CHECK (((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'::text))),
    CONSTRAINT guest_access_operations_operation_type_check CHECK ((operation_type = ANY (ARRAY['revoke_access'::text, 'delete_guest'::text]))),
    CONSTRAINT guest_access_operations_requested_by_check CHECK ((((char_length(requested_by) >= 1) AND (char_length(requested_by) <= 256)) AND (btrim(requested_by) <> ''::text))),
    CONSTRAINT guest_access_operations_retry_check CHECK ((((status = 'retry_pending'::text) AND (next_attempt_at IS NOT NULL)) OR ((status <> 'retry_pending'::text) AND (next_attempt_at IS NULL)))),
    CONSTRAINT guest_access_operations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'retry_pending'::text, 'succeeded'::text, 'needs_review'::text])))
);


--
-- Name: guest_access_reactivation_targets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_reactivation_targets (
    reactivation_id uuid NOT NULL,
    device_id integer NOT NULL,
    hotspot_login_id integer NOT NULL,
    previous_mikrotik_username text NOT NULL,
    previous_mikrotik_user_id text,
    mikrotik_username text NOT NULL,
    mikrotik_user_id text,
    profile text NOT NULL,
    password_ciphertext text,
    password_iv text,
    password_tag text,
    router_create_state text DEFAULT 'not_started'::text NOT NULL,
    router_confirmed_at timestamp with time zone,
    original_ends_at timestamp with time zone,
    CONSTRAINT guest_access_reactivation_targ_previous_mikrotik_username_check CHECK ((btrim(previous_mikrotik_username) <> ''::text)),
    CONSTRAINT guest_access_reactivation_targets_check CHECK ((((password_ciphertext IS NULL) AND (password_iv IS NULL) AND (password_tag IS NULL)) OR ((password_ciphertext IS NOT NULL) AND (password_iv IS NOT NULL) AND (password_tag IS NOT NULL) AND (btrim(password_ciphertext) <> ''::text) AND (btrim(password_iv) <> ''::text) AND (btrim(password_tag) <> ''::text)))),
    CONSTRAINT guest_access_reactivation_targets_check1 CHECK ((((router_create_state = 'confirmed'::text) AND (mikrotik_user_id IS NOT NULL) AND (router_confirmed_at IS NOT NULL)) OR ((router_create_state <> 'confirmed'::text) AND (mikrotik_user_id IS NULL) AND (router_confirmed_at IS NULL)))),
    CONSTRAINT guest_access_reactivation_targets_device_id_check CHECK ((device_id > 0)),
    CONSTRAINT guest_access_reactivation_targets_hotspot_login_id_check CHECK ((hotspot_login_id > 0)),
    CONSTRAINT guest_access_reactivation_targets_mikrotik_user_id_check CHECK (((mikrotik_user_id IS NULL) OR ((mikrotik_user_id ~ '^\*[a-fA-F0-9]+$'::text) AND (mikrotik_user_id <> '*0'::text)))),
    CONSTRAINT guest_access_reactivation_targets_mikrotik_username_check CHECK ((mikrotik_username ~ '^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$'::text)),
    CONSTRAINT guest_access_reactivation_targets_profile_check CHECK ((((char_length(profile) >= 1) AND (char_length(profile) <= 128)) AND (btrim(profile) <> ''::text))),
    CONSTRAINT guest_access_reactivation_targets_router_create_state_check CHECK ((router_create_state = ANY (ARRAY['not_started'::text, 'outcome_unknown'::text, 'confirmed'::text])))
);


--
-- Name: guest_access_reactivations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_access_reactivations (
    id uuid NOT NULL,
    registration_id integer NOT NULL,
    revocation_operation_id uuid NOT NULL,
    requested_by text NOT NULL,
    idempotency_key uuid NOT NULL,
    duration_hours integer,
    previous_expires_at timestamp with time zone NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    new_expires_at timestamp with time zone NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error_code text,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    reactivation_mode text DEFAULT 'renew_expired'::text NOT NULL,
    CONSTRAINT guest_access_reactivations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT guest_access_reactivations_check2 CHECK ((((status = 'succeeded'::text) AND (completed_at IS NOT NULL) AND (last_error_code IS NULL)) OR ((status <> 'succeeded'::text) AND (completed_at IS NULL)))),
    CONSTRAINT guest_access_reactivations_duration_hours_check CHECK ((duration_hours = ANY (ARRAY[24, 120, 240, 360, 480, 600, 720]))),
    CONSTRAINT guest_access_reactivations_last_error_code_check CHECK (((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'::text))),
    CONSTRAINT guest_access_reactivations_mode_deadline_check CHECK ((((reactivation_mode = 'renew_expired'::text) AND (duration_hours IS NOT NULL) AND (previous_expires_at <= starts_at) AND (starts_at < (previous_expires_at + '10 days'::interval)) AND (new_expires_at = (starts_at + ((duration_hours)::double precision * '01:00:00'::interval)))) OR ((reactivation_mode = 'resume_original'::text) AND (duration_hours IS NULL) AND (starts_at < previous_expires_at) AND (new_expires_at = previous_expires_at)) OR ((reactivation_mode = 'holiday_approval'::text) AND (duration_hours IS NULL) AND (previous_expires_at <= starts_at) AND (starts_at < (previous_expires_at + '10 days'::interval)) AND (new_expires_at > starts_at) AND (new_expires_at <= (starts_at + '720:00:00'::interval))))),
    CONSTRAINT guest_access_reactivations_reactivation_mode_check CHECK ((reactivation_mode = ANY (ARRAY['renew_expired'::text, 'resume_original'::text, 'holiday_approval'::text]))),
    CONSTRAINT guest_access_reactivations_requested_by_check CHECK ((((char_length(requested_by) >= 1) AND (char_length(requested_by) <= 256)) AND (btrim(requested_by) <> ''::text))),
    CONSTRAINT guest_access_reactivations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'retry_pending'::text, 'succeeded'::text, 'needs_review'::text, 'cancelled'::text])))
);


--
-- Name: guest_activation_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_activation_operations (
    id uuid NOT NULL,
    registration_id integer NOT NULL,
    device_id integer NOT NULL,
    mikrotik_username text NOT NULL,
    mikrotik_user_id text,
    password_ciphertext text NOT NULL,
    password_iv text NOT NULL,
    password_tag text NOT NULL,
    profile text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    status text DEFAULT 'prepared'::text NOT NULL,
    router_create_state text DEFAULT 'not_started'::text NOT NULL,
    cancellation_requested_at timestamp with time zone,
    claim_token uuid,
    lease_until timestamp with time zone,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT guest_activation_cancellation_check CHECK (((status <> ALL (ARRAY['cleanup_pending'::text, 'cancelled'::text])) OR (cancellation_requested_at IS NOT NULL))),
    CONSTRAINT guest_activation_claim_check CHECK ((((status = 'running'::text) AND (claim_token IS NOT NULL) AND (lease_until IS NOT NULL)) OR ((status <> 'running'::text) AND (claim_token IS NULL) AND (lease_until IS NULL)))),
    CONSTRAINT guest_activation_completion_check CHECK ((((status = ANY (ARRAY['succeeded'::text, 'cancelled'::text])) AND (completed_at IS NOT NULL)) OR ((status <> ALL (ARRAY['succeeded'::text, 'cancelled'::text])) AND (completed_at IS NULL)))),
    CONSTRAINT guest_activation_confirmed_router_check CHECK (((router_create_state <> 'confirmed'::text) OR (mikrotik_user_id IS NOT NULL))),
    CONSTRAINT guest_activation_operations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT guest_activation_operations_check CHECK ((ends_at > starts_at)),
    CONSTRAINT guest_activation_operations_last_error_code_check CHECK (((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'::text))),
    CONSTRAINT guest_activation_operations_mikrotik_user_id_check CHECK (((mikrotik_user_id IS NULL) OR ((mikrotik_user_id ~ '^\*[a-fA-F0-9]+$'::text) AND (mikrotik_user_id <> '*0'::text)))),
    CONSTRAINT guest_activation_operations_password_ciphertext_check CHECK ((((char_length(password_ciphertext) >= 4) AND (char_length(password_ciphertext) <= 2048)) AND ((char_length(password_ciphertext) % 4) = 0) AND (password_ciphertext ~ '^[A-Za-z0-9+/]+={0,2}$'::text) AND (octet_length(decode(password_ciphertext, 'base64'::text)) > 0))),
    CONSTRAINT guest_activation_operations_password_iv_check CHECK (((password_iv ~ '^[A-Za-z0-9+/]{16}$'::text) AND (octet_length(decode(password_iv, 'base64'::text)) = 12))),
    CONSTRAINT guest_activation_operations_password_tag_check CHECK (((password_tag ~ '^[A-Za-z0-9+/]{22}==$'::text) AND (octet_length(decode(password_tag, 'base64'::text)) = 16))),
    CONSTRAINT guest_activation_operations_profile_check CHECK ((((char_length(profile) >= 1) AND (char_length(profile) <= 128)) AND (btrim(profile) <> ''::text))),
    CONSTRAINT guest_activation_operations_router_create_state_check CHECK ((router_create_state = ANY (ARRAY['not_started'::text, 'outcome_unknown'::text, 'confirmed'::text]))),
    CONSTRAINT guest_activation_operations_status_check CHECK ((status = ANY (ARRAY['prepared'::text, 'running'::text, 'retry_pending'::text, 'succeeded'::text, 'cleanup_pending'::text, 'cancelled'::text, 'needs_review'::text]))),
    CONSTRAINT guest_activation_retry_check CHECK ((((status = 'retry_pending'::text) AND (next_attempt_at IS NOT NULL)) OR ((status <> 'retry_pending'::text) AND (next_attempt_at IS NULL)))),
    CONSTRAINT guest_activation_stable_username CHECK ((mikrotik_username = ((((('guest-'::text || (registration_id)::text) || '-'::text) || (device_id)::text) || '-'::text) || "left"(replace((id)::text, '-'::text, ''::text), 8)))),
    CONSTRAINT guest_activation_success_check CHECK (((status <> 'succeeded'::text) OR ((router_create_state = 'confirmed'::text) AND (mikrotik_user_id IS NOT NULL) AND (cancellation_requested_at IS NULL) AND (last_error_code IS NULL))))
);


--
-- Name: hotspot_logins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hotspot_logins (
    id integer NOT NULL,
    registration_id integer NOT NULL,
    mikrotik_username text NOT NULL,
    mikrotik_user_id text,
    profile text NOT NULL,
    login_method text DEFAULT 'email_otp'::text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    starts_at timestamp with time zone,
    ends_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_ciphertext text,
    password_iv text,
    password_tag text,
    device_id integer,
    CONSTRAINT hotspot_logins_import_times_check CHECK ((((starts_at IS NOT NULL) AND (ends_at IS NOT NULL)) OR (login_method = 'router_import'::text)))
);


--
-- Name: CONSTRAINT hotspot_logins_import_times_check ON hotspot_logins; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT hotspot_logins_import_times_check ON public.hotspot_logins IS 'Only explicit router imports may have unknown wall-clock start or expiry; router usage counters are not wall-clock timestamps.';


--
-- Name: hotspot_logins_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.hotspot_logins_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: hotspot_logins_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.hotspot_logins_id_seq OWNED BY public.hotspot_logins.id;


--
-- Name: qr_access_tokens_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.qr_access_tokens ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.qr_access_tokens_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: qr_pairing_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.qr_pairing_sessions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.qr_pairing_sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: registration_devices_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.registration_devices_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: registration_devices_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.registration_devices_id_seq OWNED BY public.registration_devices.id;


--
-- Name: registrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.registrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: registrations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.registrations_id_seq OWNED BY public.registrations.id;


--
-- Name: router_cleanup_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.router_cleanup_jobs (
    id uuid NOT NULL,
    requested_by text NOT NULL,
    target_username text NOT NULL,
    requested_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    status text DEFAULT 'preview_pending'::text NOT NULL,
    plan_json jsonb,
    plan_digest text,
    plan_expires_at timestamp with time zone,
    confirmed_digest text,
    confirmed_at timestamp with time zone,
    claim_token uuid,
    lease_until timestamp with time zone,
    completed_at timestamp with time zone,
    result_json jsonb,
    error_code text,
    CONSTRAINT router_cleanup_jobs_check1 CHECK ((((confirmed_digest IS NULL) AND (confirmed_at IS NULL)) OR (((plan_digest IS NOT NULL) AND (confirmed_digest = plan_digest) AND (confirmed_at >= requested_at) AND (confirmed_at < plan_expires_at)) IS TRUE))),
    CONSTRAINT router_cleanup_jobs_check2 CHECK ((((claim_token IS NULL) AND (lease_until IS NULL)) OR ((claim_token IS NOT NULL) AND (lease_until IS NOT NULL) AND (lease_until > requested_at)))),
    CONSTRAINT router_cleanup_jobs_check3 CHECK (((completed_at IS NULL) OR (completed_at >= requested_at))),
    CONSTRAINT router_cleanup_jobs_check4 CHECK ((((status = 'preview_pending'::text) AND (plan_json IS NULL) AND (confirmed_at IS NULL) AND (claim_token IS NULL) AND (completed_at IS NULL) AND (result_json IS NULL) AND (error_code IS NULL)) OR ((status = 'preview_running'::text) AND (plan_json IS NULL) AND (confirmed_at IS NULL) AND (claim_token IS NOT NULL) AND (completed_at IS NULL) AND (result_json IS NULL) AND (error_code IS NULL)) OR ((status = 'awaiting_confirmation'::text) AND (plan_json IS NOT NULL) AND (confirmed_at IS NULL) AND (claim_token IS NULL) AND (completed_at IS NULL) AND (result_json IS NULL) AND (error_code IS NULL)) OR ((status = 'execution_pending'::text) AND (plan_json IS NOT NULL) AND (confirmed_at IS NOT NULL) AND (claim_token IS NULL) AND (completed_at IS NULL) AND (result_json IS NULL) AND (error_code IS NULL)) OR ((status = 'executing'::text) AND (plan_json IS NOT NULL) AND (confirmed_at IS NOT NULL) AND (claim_token IS NOT NULL) AND (completed_at IS NULL) AND (result_json IS NULL) AND (error_code IS NULL)) OR ((status = 'succeeded'::text) AND (plan_json IS NOT NULL) AND (confirmed_at IS NOT NULL) AND (claim_token IS NULL) AND (completed_at IS NOT NULL) AND (result_json IS NOT NULL) AND (error_code IS NULL)) OR ((status = ANY (ARRAY['needs_review'::text, 'failed'::text, 'expired'::text, 'cancelled'::text])) AND (claim_token IS NULL) AND (completed_at IS NOT NULL)))),
    CONSTRAINT router_cleanup_jobs_error_code_check CHECK (((error_code IS NULL) OR (error_code = ANY (ARRAY['PREVIEW_FAILED'::text, 'EXECUTION_UNCONFIRMED'::text, 'PLAN_EXPIRED'::text, 'WORKER_INTERRUPTED'::text, 'AUDIT_UNAVAILABLE'::text, 'DATABASE_UNAVAILABLE'::text, 'TARGET_CHANGED'::text])))),
    CONSTRAINT router_cleanup_jobs_plan_digest_check CHECK (((plan_digest IS NULL) OR (plan_digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT router_cleanup_jobs_plan_versions_check CHECK ((((plan_json IS NULL) AND (plan_digest IS NULL) AND (plan_expires_at IS NULL)) OR (((jsonb_typeof(plan_json) = 'object'::text) AND (octet_length((plan_json)::text) <= 262144) AND (jsonb_typeof((plan_json -> 'version'::text)) = 'number'::text) AND (((plan_json ->> 'version'::text) = '1'::text) OR (((plan_json ->> 'version'::text) = '2'::text) AND (jsonb_typeof((plan_json -> 'databaseDigest'::text)) = 'string'::text) AND ((plan_json ->> 'databaseDigest'::text) ~ '^[a-f0-9]{64}$'::text))) AND ((plan_json ->> 'actor'::text) = requested_by) AND ((plan_json ->> 'username'::text) = target_username) AND (jsonb_typeof((plan_json -> 'registrationId'::text)) = 'number'::text) AND (jsonb_typeof((plan_json -> 'createdAt'::text)) = 'number'::text) AND (jsonb_typeof((plan_json -> 'entries'::text)) = 'object'::text) AND (plan_digest IS NOT NULL) AND ((plan_json ->> 'digest'::text) = plan_digest) AND (plan_expires_at > requested_at)) IS TRUE))),
    CONSTRAINT router_cleanup_jobs_requested_by_check CHECK ((((char_length(requested_by) >= 1) AND (char_length(requested_by) <= 256)) AND (btrim(requested_by) <> ''::text))),
    CONSTRAINT router_cleanup_jobs_result_json_check CHECK (((result_json IS NULL) OR ((jsonb_typeof(result_json) = 'object'::text) AND (octet_length((result_json)::text) <= 65536)))),
    CONSTRAINT router_cleanup_jobs_status_check CHECK ((status = ANY (ARRAY['preview_pending'::text, 'preview_running'::text, 'awaiting_confirmation'::text, 'execution_pending'::text, 'executing'::text, 'succeeded'::text, 'needs_review'::text, 'failed'::text, 'expired'::text, 'cancelled'::text]))),
    CONSTRAINT router_cleanup_jobs_target_username_check CHECK (((target_username ~ '^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$'::text) AND (char_length(target_username) <= 160)))
);


--
-- Name: router_reconciliation_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.router_reconciliation_jobs (
    id uuid NOT NULL,
    requested_by text NOT NULL,
    requested_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    claim_token uuid,
    lease_until timestamp with time zone,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    error_code text,
    transport_warning text,
    result_json jsonb,
    CONSTRAINT router_reconciliation_jobs_attempt_count_check CHECK (((attempt_count >= 0) AND (attempt_count <= 10))),
    CONSTRAINT router_reconciliation_jobs_check CHECK (((started_at IS NULL) OR (started_at >= requested_at))),
    CONSTRAINT router_reconciliation_jobs_check1 CHECK (((completed_at IS NULL) OR ((started_at IS NOT NULL) AND (completed_at >= started_at)))),
    CONSTRAINT router_reconciliation_jobs_check2 CHECK ((((status = 'pending'::text) AND (attempt_count = 0) AND (started_at IS NULL) AND (completed_at IS NULL) AND (claim_token IS NULL) AND (lease_until IS NULL) AND (error_code IS NULL) AND (result_json IS NULL) AND (transport_warning IS NULL)) OR ((status = 'running'::text) AND (attempt_count >= 1) AND (started_at IS NOT NULL) AND (completed_at IS NULL) AND (claim_token IS NOT NULL) AND (lease_until IS NOT NULL) AND (lease_until > started_at) AND (error_code IS NULL) AND (result_json IS NULL)) OR ((status = 'succeeded'::text) AND (attempt_count >= 1) AND (started_at IS NOT NULL) AND (completed_at IS NOT NULL) AND (claim_token IS NULL) AND (lease_until IS NULL) AND (error_code IS NULL) AND (result_json IS NOT NULL)) OR ((status = 'failed'::text) AND (attempt_count >= 1) AND (started_at IS NOT NULL) AND (completed_at IS NOT NULL) AND (claim_token IS NULL) AND (lease_until IS NULL) AND (error_code IS NOT NULL) AND (result_json IS NULL)))),
    CONSTRAINT router_reconciliation_jobs_error_code_check CHECK (((error_code IS NULL) OR (error_code = ANY (ARRAY['DATABASE_UNAVAILABLE'::text, 'DATABASE_INVENTORY_INVALID'::text, 'ROUTER_UNAVAILABLE'::text, 'ROUTER_SNAPSHOT_INVALID'::text, 'DATABASE_CHANGED_DURING_CHECK'::text, 'COMPARISON_FAILED'::text, 'RESULT_TOO_LARGE'::text, 'WORKER_TIMEOUT'::text])))),
    CONSTRAINT router_reconciliation_jobs_requested_by_check CHECK ((((char_length(requested_by) >= 1) AND (char_length(requested_by) <= 256)) AND (btrim(requested_by) <> ''::text))),
    CONSTRAINT router_reconciliation_jobs_result_json_check CHECK (((result_json IS NULL) OR ((jsonb_typeof(result_json) = 'object'::text) AND (result_json ? 'state'::text) AND ((result_json ->> 'state'::text) = ANY (ARRAY['aligned'::text, 'differences'::text, 'in_progress'::text, 'needs_review'::text])) AND (octet_length((result_json)::text) <= 16777216)))),
    CONSTRAINT router_reconciliation_jobs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT router_reconciliation_jobs_transport_warning_check CHECK (((transport_warning IS NULL) OR (transport_warning = ANY (ARRAY['HTTP_UNENCRYPTED'::text, 'TLS_INSECURE'::text]))))
);


--
-- Name: sms_otp_challenges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sms_otp_challenges (
    id uuid NOT NULL,
    registration_id integer NOT NULL,
    device_id integer NOT NULL,
    phone text NOT NULL,
    code_hash text NOT NULL,
    code_length integer NOT NULL,
    purpose text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    dispatch_status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    max_attempts integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    accepted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sms_otp_accepted_check CHECK (((dispatch_status = 'accepted'::text) = (accepted_at IS NOT NULL))),
    CONSTRAINT sms_otp_attempts_check CHECK (((max_attempts > 0) AND ((attempt_count >= 0) AND (attempt_count <= max_attempts)))),
    CONSTRAINT sms_otp_consumed_check CHECK (((status = 'consumed'::text) = (consumed_at IS NOT NULL))),
    CONSTRAINT sms_otp_consumed_dispatch_check CHECK (((status <> 'consumed'::text) OR (dispatch_status = ANY (ARRAY['accepted'::text, 'outcome_unknown'::text])))),
    CONSTRAINT sms_otp_dispatch_check CHECK ((dispatch_status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'outcome_unknown'::text]))),
    CONSTRAINT sms_otp_expiry_check CHECK ((expires_at > created_at)),
    CONSTRAINT sms_otp_hash_check CHECK ((code_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT sms_otp_length_check CHECK (((code_length >= 4) AND (code_length <= 6))),
    CONSTRAINT sms_otp_locked_check CHECK (((status <> 'locked'::text) OR (attempt_count = max_attempts))),
    CONSTRAINT sms_otp_phone_check CHECK ((phone ~ '^\+[1-9][0-9]{7,14}$'::text)),
    CONSTRAINT sms_otp_purpose_check CHECK ((purpose = ANY (ARRAY['initial_registration'::text, 'additional_device'::text]))),
    CONSTRAINT sms_otp_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'consumed'::text, 'expired'::text, 'cancelled'::text, 'locked'::text])))
);


--
-- Name: sms_otp_security_budgets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sms_otp_security_budgets (
    budget_key text NOT NULL,
    used integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT sms_otp_budget_key_check CHECK ((budget_key ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT sms_otp_budget_used_check CHECK ((used > 0))
);


--
-- Name: email_otps id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otps ALTER COLUMN id SET DEFAULT nextval('public.email_otps_id_seq'::regclass);


--
-- Name: hotspot_logins id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hotspot_logins ALTER COLUMN id SET DEFAULT nextval('public.hotspot_logins_id_seq'::regclass);


--
-- Name: registration_devices id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registration_devices ALTER COLUMN id SET DEFAULT nextval('public.registration_devices_id_seq'::regclass);


--
-- Name: registrations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registrations ALTER COLUMN id SET DEFAULT nextval('public.registrations_id_seq'::regclass);


--
-- Name: admin_audit_log admin_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit_log
    ADD CONSTRAINT admin_audit_log_pkey PRIMARY KEY (id);


--
-- Name: email_otp_security_budgets email_otp_security_budgets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otp_security_budgets
    ADD CONSTRAINT email_otp_security_budgets_pkey PRIMARY KEY (budget_key);


--
-- Name: email_otps email_otps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otps
    ADD CONSTRAINT email_otps_pkey PRIMARY KEY (id);


--
-- Name: guest_access_extension_targets guest_access_extension_targets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_extension_targets
    ADD CONSTRAINT guest_access_extension_targets_pkey PRIMARY KEY (extension_id, hotspot_login_id);


--
-- Name: guest_access_extensions guest_access_extensions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_extensions
    ADD CONSTRAINT guest_access_extensions_pkey PRIMARY KEY (id);


--
-- Name: guest_access_extensions guest_access_extensions_requested_by_idempotency_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_extensions
    ADD CONSTRAINT guest_access_extensions_requested_by_idempotency_key_key UNIQUE (requested_by, idempotency_key);


--
-- Name: guest_access_operation_targets guest_access_operation_targets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operation_targets
    ADD CONSTRAINT guest_access_operation_targets_pkey PRIMARY KEY (operation_id, hotspot_login_id);


--
-- Name: guest_access_operations guest_access_operations_id_registration_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operations
    ADD CONSTRAINT guest_access_operations_id_registration_unique UNIQUE (id, registration_id);


--
-- Name: guest_access_operations guest_access_operations_idempotency_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operations
    ADD CONSTRAINT guest_access_operations_idempotency_unique UNIQUE (requested_by, idempotency_key);


--
-- Name: guest_access_operations guest_access_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operations
    ADD CONSTRAINT guest_access_operations_pkey PRIMARY KEY (id);


--
-- Name: guest_access_reactivation_targets guest_access_reactivation_tar_reactivation_id_hotspot_login_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivation_targets
    ADD CONSTRAINT guest_access_reactivation_tar_reactivation_id_hotspot_login_key UNIQUE (reactivation_id, hotspot_login_id);


--
-- Name: guest_access_reactivation_targets guest_access_reactivation_targets_mikrotik_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivation_targets
    ADD CONSTRAINT guest_access_reactivation_targets_mikrotik_username_key UNIQUE (mikrotik_username);


--
-- Name: guest_access_reactivation_targets guest_access_reactivation_targets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivation_targets
    ADD CONSTRAINT guest_access_reactivation_targets_pkey PRIMARY KEY (reactivation_id, device_id);


--
-- Name: guest_access_reactivations guest_access_reactivations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivations
    ADD CONSTRAINT guest_access_reactivations_pkey PRIMARY KEY (id);


--
-- Name: guest_access_reactivations guest_access_reactivations_requested_by_idempotency_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivations
    ADD CONSTRAINT guest_access_reactivations_requested_by_idempotency_key_key UNIQUE (requested_by, idempotency_key);


--
-- Name: guest_activation_operations guest_activation_one_device; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_activation_operations
    ADD CONSTRAINT guest_activation_one_device UNIQUE (registration_id, device_id);


--
-- Name: guest_activation_operations guest_activation_operations_mikrotik_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_activation_operations
    ADD CONSTRAINT guest_activation_operations_mikrotik_username_key UNIQUE (mikrotik_username);


--
-- Name: guest_activation_operations guest_activation_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_activation_operations
    ADD CONSTRAINT guest_activation_operations_pkey PRIMARY KEY (id);


--
-- Name: hotspot_logins hotspot_logins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hotspot_logins
    ADD CONSTRAINT hotspot_logins_pkey PRIMARY KEY (id);


--
-- Name: qr_access_tokens qr_access_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_access_tokens
    ADD CONSTRAINT qr_access_tokens_pkey PRIMARY KEY (id);


--
-- Name: qr_access_tokens qr_access_tokens_token_hash_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_access_tokens
    ADD CONSTRAINT qr_access_tokens_token_hash_unique UNIQUE (token_hash);


--
-- Name: qr_pairing_sessions qr_pairing_sessions_pairing_code_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_pairing_sessions
    ADD CONSTRAINT qr_pairing_sessions_pairing_code_hash_key UNIQUE (pairing_code_hash);


--
-- Name: qr_pairing_sessions qr_pairing_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_pairing_sessions
    ADD CONSTRAINT qr_pairing_sessions_pkey PRIMARY KEY (id);


--
-- Name: registration_devices registration_devices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registration_devices
    ADD CONSTRAINT registration_devices_pkey PRIMARY KEY (id);


--
-- Name: registration_devices registration_devices_registration_id_id_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registration_devices
    ADD CONSTRAINT registration_devices_registration_id_id_unique UNIQUE (registration_id, id);


--
-- Name: registration_devices registration_devices_registration_mac_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registration_devices
    ADD CONSTRAINT registration_devices_registration_mac_unique UNIQUE (registration_id, client_mac);


--
-- Name: registrations registrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registrations
    ADD CONSTRAINT registrations_pkey PRIMARY KEY (id);


--
-- Name: router_cleanup_jobs router_cleanup_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.router_cleanup_jobs
    ADD CONSTRAINT router_cleanup_jobs_pkey PRIMARY KEY (id);


--
-- Name: router_reconciliation_jobs router_reconciliation_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.router_reconciliation_jobs
    ADD CONSTRAINT router_reconciliation_jobs_pkey PRIMARY KEY (id);


--
-- Name: sms_otp_challenges sms_otp_challenges_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sms_otp_challenges
    ADD CONSTRAINT sms_otp_challenges_pkey PRIMARY KEY (id);


--
-- Name: sms_otp_security_budgets sms_otp_security_budgets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sms_otp_security_budgets
    ADD CONSTRAINT sms_otp_security_budgets_pkey PRIMARY KEY (budget_key);


--
-- Name: admin_audit_log_action_occurred_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_audit_log_action_occurred_at_idx ON public.admin_audit_log USING btree (action, occurred_at DESC);


--
-- Name: admin_audit_log_occurred_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_audit_log_occurred_at_idx ON public.admin_audit_log USING btree (occurred_at DESC);


--
-- Name: admin_audit_log_target_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_audit_log_target_idx ON public.admin_audit_log USING btree (target_type, target_id);


--
-- Name: email_otp_security_budgets_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_otp_security_budgets_expiry_idx ON public.email_otp_security_budgets USING btree (expires_at);


--
-- Name: email_otps_device_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_otps_device_expires_idx ON public.email_otps USING btree (device_id, expires_at DESC);


--
-- Name: email_otps_open_device_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_otps_open_device_idx ON public.email_otps USING btree (device_id, expires_at DESC) WHERE (consumed = false);


--
-- Name: email_otps_registration_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_otps_registration_id_idx ON public.email_otps USING btree (registration_id);


--
-- Name: email_otps_verify_token_hash_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_otps_verify_token_hash_idx ON public.email_otps USING btree (verify_token_hash);


--
-- Name: guest_access_extensions_one_open_registration; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guest_access_extensions_one_open_registration ON public.guest_access_extensions USING btree (registration_id) WHERE (status = ANY (ARRAY['pending'::text, 'retry_pending'::text, 'needs_review'::text]));


--
-- Name: guest_access_extensions_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_access_extensions_queue ON public.guest_access_extensions USING btree (requested_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retry_pending'::text]));


--
-- Name: guest_access_operations_expired_claims; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_access_operations_expired_claims ON public.guest_access_operations USING btree (lease_until, id) WHERE (status = 'running'::text);


--
-- Name: guest_access_operations_one_open_registration; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guest_access_operations_one_open_registration ON public.guest_access_operations USING btree (registration_id) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text, 'retry_pending'::text, 'needs_review'::text]));


--
-- Name: guest_access_operations_pending_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_access_operations_pending_queue ON public.guest_access_operations USING btree (requested_at, id) WHERE (status = 'pending'::text);


--
-- Name: guest_access_operations_retry_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_access_operations_retry_queue ON public.guest_access_operations USING btree (next_attempt_at, id) WHERE (status = 'retry_pending'::text);


--
-- Name: guest_access_reactivations_one_open_registration; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guest_access_reactivations_one_open_registration ON public.guest_access_reactivations USING btree (registration_id) WHERE (status = ANY (ARRAY['pending'::text, 'retry_pending'::text, 'needs_review'::text]));


--
-- Name: guest_access_reactivations_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_access_reactivations_queue ON public.guest_access_reactivations USING btree (requested_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retry_pending'::text]));


--
-- Name: guest_activation_cleanup_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_activation_cleanup_queue ON public.guest_activation_operations USING btree (updated_at, id) WHERE (status = 'cleanup_pending'::text);


--
-- Name: guest_activation_expired_claims; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_activation_expired_claims ON public.guest_activation_operations USING btree (lease_until, id) WHERE (status = 'running'::text);


--
-- Name: guest_activation_retry_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_activation_retry_queue ON public.guest_activation_operations USING btree (next_attempt_at, id) WHERE (status = 'retry_pending'::text);


--
-- Name: hotspot_logins_device_id_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX hotspot_logins_device_id_unique_idx ON public.hotspot_logins USING btree (device_id) WHERE (device_id IS NOT NULL);


--
-- Name: hotspot_logins_registration_device_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hotspot_logins_registration_device_idx ON public.hotspot_logins USING btree (registration_id, device_id);


--
-- Name: hotspot_logins_registration_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hotspot_logins_registration_id_idx ON public.hotspot_logins USING btree (registration_id);


--
-- Name: qr_access_tokens_consumed_registration_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_access_tokens_consumed_registration_idx ON public.qr_access_tokens USING btree (consumed_registration_id) WHERE (consumed_registration_id IS NOT NULL);


--
-- Name: qr_access_tokens_one_available_per_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX qr_access_tokens_one_available_per_type_idx ON public.qr_access_tokens USING btree (access_type) WHERE (status = 'available'::text);


--
-- Name: qr_access_tokens_open_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_access_tokens_open_expires_idx ON public.qr_access_tokens USING btree (expires_at) WHERE (consumed_at IS NULL);


--
-- Name: qr_access_tokens_reservation_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_access_tokens_reservation_expires_idx ON public.qr_access_tokens USING btree (reservation_expires_at) WHERE (status = 'reserved'::text);


--
-- Name: qr_access_tokens_type_status_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_access_tokens_type_status_expires_idx ON public.qr_access_tokens USING btree (access_type, status, expires_at);


--
-- Name: qr_pairing_sessions_claimed_device_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_pairing_sessions_claimed_device_idx ON public.qr_pairing_sessions USING btree (claimed_device_id) WHERE (claimed_device_id IS NOT NULL);


--
-- Name: qr_pairing_sessions_pending_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_pairing_sessions_pending_expires_idx ON public.qr_pairing_sessions USING btree (expires_at) WHERE (status = 'pending'::text);


--
-- Name: qr_pairing_sessions_token_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX qr_pairing_sessions_token_status_idx ON public.qr_pairing_sessions USING btree (qr_access_token_id, status);


--
-- Name: qr_pairing_sessions_token_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX qr_pairing_sessions_token_unique_idx ON public.qr_pairing_sessions USING btree (qr_access_token_id);


--
-- Name: registration_devices_client_mac_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX registration_devices_client_mac_idx ON public.registration_devices USING btree (client_mac);


--
-- Name: registration_devices_registration_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX registration_devices_registration_id_idx ON public.registration_devices USING btree (registration_id);


--
-- Name: registration_devices_registration_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX registration_devices_registration_status_idx ON public.registration_devices USING btree (registration_id, status);


--
-- Name: registrations_client_mac_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX registrations_client_mac_idx ON public.registrations USING btree (client_mac);


--
-- Name: router_cleanup_jobs_latest; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX router_cleanup_jobs_latest ON public.router_cleanup_jobs USING btree (requested_at DESC, id DESC);


--
-- Name: router_cleanup_jobs_one_open_per_target; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX router_cleanup_jobs_one_open_per_target ON public.router_cleanup_jobs USING btree (target_username) WHERE (status = ANY (ARRAY['preview_pending'::text, 'preview_running'::text, 'awaiting_confirmation'::text, 'execution_pending'::text, 'executing'::text]));


--
-- Name: router_reconciliation_jobs_latest; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX router_reconciliation_jobs_latest ON public.router_reconciliation_jobs USING btree (requested_at DESC, id DESC);


--
-- Name: router_reconciliation_jobs_one_open; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX router_reconciliation_jobs_one_open ON public.router_reconciliation_jobs USING btree ((true)) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]));


--
-- Name: sms_otp_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sms_otp_expiry_idx ON public.sms_otp_challenges USING btree (expires_at);


--
-- Name: sms_otp_pending_device_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX sms_otp_pending_device_unique ON public.sms_otp_challenges USING btree (device_id) WHERE (status = 'pending'::text);


--
-- Name: sms_otp_phone_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sms_otp_phone_created_idx ON public.sms_otp_challenges USING btree (phone, created_at);


--
-- Name: sms_otp_registration_device_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sms_otp_registration_device_idx ON public.sms_otp_challenges USING btree (registration_id, device_id);


--
-- Name: sms_otp_security_budgets_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sms_otp_security_budgets_expiry_idx ON public.sms_otp_security_budgets USING btree (expires_at);


--
-- Name: router_cleanup_jobs router_cleanup_job_transition; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER router_cleanup_job_transition BEFORE INSERT OR UPDATE ON public.router_cleanup_jobs FOR EACH ROW EXECUTE FUNCTION public.guard_router_cleanup_job_transition();


--
-- Name: email_otps email_otps_device_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otps
    ADD CONSTRAINT email_otps_device_id_fkey FOREIGN KEY (device_id) REFERENCES public.registration_devices(id) ON DELETE CASCADE;


--
-- Name: email_otps email_otps_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otps
    ADD CONSTRAINT email_otps_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id);


--
-- Name: guest_access_extension_targets guest_access_extension_targets_extension_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_extension_targets
    ADD CONSTRAINT guest_access_extension_targets_extension_id_fkey FOREIGN KEY (extension_id) REFERENCES public.guest_access_extensions(id) ON DELETE CASCADE;


--
-- Name: guest_access_extensions guest_access_extensions_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_extensions
    ADD CONSTRAINT guest_access_extensions_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE CASCADE;


--
-- Name: guest_access_operation_targets guest_access_operation_targets_operation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operation_targets
    ADD CONSTRAINT guest_access_operation_targets_operation_id_fkey FOREIGN KEY (operation_id) REFERENCES public.guest_access_operations(id) ON DELETE RESTRICT;


--
-- Name: guest_access_operations guest_access_operations_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_operations
    ADD CONSTRAINT guest_access_operations_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE RESTRICT;


--
-- Name: guest_access_reactivation_targets guest_access_reactivation_targets_reactivation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivation_targets
    ADD CONSTRAINT guest_access_reactivation_targets_reactivation_id_fkey FOREIGN KEY (reactivation_id) REFERENCES public.guest_access_reactivations(id) ON DELETE CASCADE;


--
-- Name: guest_access_reactivations guest_access_reactivations_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivations
    ADD CONSTRAINT guest_access_reactivations_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE CASCADE;


--
-- Name: guest_access_reactivations guest_access_reactivations_revocation_operation_id_registr_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_access_reactivations
    ADD CONSTRAINT guest_access_reactivations_revocation_operation_id_registr_fkey FOREIGN KEY (revocation_operation_id, registration_id) REFERENCES public.guest_access_operations(id, registration_id) ON DELETE CASCADE;


--
-- Name: guest_activation_operations guest_activation_device_owner_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_activation_operations
    ADD CONSTRAINT guest_activation_device_owner_fk FOREIGN KEY (registration_id, device_id) REFERENCES public.registration_devices(registration_id, id) ON DELETE RESTRICT;


--
-- Name: guest_activation_operations guest_activation_operations_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_activation_operations
    ADD CONSTRAINT guest_activation_operations_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE RESTRICT;


--
-- Name: hotspot_logins hotspot_logins_device_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hotspot_logins
    ADD CONSTRAINT hotspot_logins_device_id_fkey FOREIGN KEY (device_id) REFERENCES public.registration_devices(id) ON DELETE CASCADE;


--
-- Name: hotspot_logins hotspot_logins_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hotspot_logins
    ADD CONSTRAINT hotspot_logins_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id);


--
-- Name: qr_access_tokens qr_access_tokens_consumed_device_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_access_tokens
    ADD CONSTRAINT qr_access_tokens_consumed_device_fkey FOREIGN KEY (consumed_device_id) REFERENCES public.registration_devices(id);


--
-- Name: qr_access_tokens qr_access_tokens_consumed_registration_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_access_tokens
    ADD CONSTRAINT qr_access_tokens_consumed_registration_fkey FOREIGN KEY (consumed_registration_id) REFERENCES public.registrations(id);


--
-- Name: qr_access_tokens qr_access_tokens_replacement_token_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_access_tokens
    ADD CONSTRAINT qr_access_tokens_replacement_token_fkey FOREIGN KEY (replacement_token_id) REFERENCES public.qr_access_tokens(id);


--
-- Name: qr_pairing_sessions qr_pairing_sessions_claimed_device_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_pairing_sessions
    ADD CONSTRAINT qr_pairing_sessions_claimed_device_id_fkey FOREIGN KEY (claimed_device_id) REFERENCES public.registration_devices(id);


--
-- Name: qr_pairing_sessions qr_pairing_sessions_claimed_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_pairing_sessions
    ADD CONSTRAINT qr_pairing_sessions_claimed_registration_id_fkey FOREIGN KEY (claimed_registration_id) REFERENCES public.registrations(id);


--
-- Name: qr_pairing_sessions qr_pairing_sessions_qr_access_token_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qr_pairing_sessions
    ADD CONSTRAINT qr_pairing_sessions_qr_access_token_id_fkey FOREIGN KEY (qr_access_token_id) REFERENCES public.qr_access_tokens(id);


--
-- Name: registration_devices registration_devices_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registration_devices
    ADD CONSTRAINT registration_devices_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE CASCADE;


--
-- Name: registrations registrations_access_revocation_operation_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.registrations
    ADD CONSTRAINT registrations_access_revocation_operation_fk FOREIGN KEY (access_revocation_operation_id, id) REFERENCES public.guest_access_operations(id, registration_id) ON DELETE RESTRICT;


--
-- Name: sms_otp_challenges sms_otp_challenges_device_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sms_otp_challenges
    ADD CONSTRAINT sms_otp_challenges_device_id_fkey FOREIGN KEY (device_id) REFERENCES public.registration_devices(id) ON DELETE CASCADE;


--
-- Name: sms_otp_challenges sms_otp_challenges_registration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sms_otp_challenges
    ADD CONSTRAINT sms_otp_challenges_registration_id_fkey FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--

\unrestrict 4OgrvUuwXCzFW0losebJp9LgVCutjBfu4NzsnU8nsnSbakF1SmqHSVyQdDZDcnW

-- 2026-11-29: queue tables wake the portal's workers (migrations/20261129-worker-wakeup-notify.sql)
CREATE FUNCTION guest_portal_admin.notify_guest_portal_work() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  -- Wakes the portal's queue workers (LISTEN guest_portal_work). Identical notifications in one
  -- transaction are merged by PostgreSQL; the payload is only the table name.
  PERFORM pg_notify('guest_portal_work', TG_TABLE_NAME);
  RETURN NULL;
END;
$$;

CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.admin_audit_log FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_extensions FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_operations FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_reactivations FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.router_cleanup_jobs FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.router_reconciliation_jobs FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();

-- Migration history (deploy/migrate.sh). Every file in app/migrations/ that this schema already
-- contains MUST be listed here, in the same commit that adds the file.
-- One row, written by the portal, read by the admin's /readyz (20261218-portal-heartbeat.sql).
CREATE TABLE public.portal_heartbeat (
    id smallint PRIMARY KEY CHECK (id = 1),
    beat_at timestamp with time zone NOT NULL
);

CREATE TABLE guest_portal_admin.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO guest_portal_admin.schema_migrations(name) VALUES
  ('20261122-holiday-approval.sql'),
  ('20261129-neutral-display-labels.sql'),
  ('20261129-worker-wakeup-notify.sql'),
  ('20261218-portal-heartbeat.sql');

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA guest_portal_admin FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA guest_portal_admin FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guard_router_cleanup_job_transition() FROM PUBLIC;
