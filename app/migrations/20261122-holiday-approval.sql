-- Holiday access (30 days) needs an administrator's approval.
--
-- Guests may still request 30 days during registration, but start with 24 hours.
-- The request is stored on the registration; an administrator approves or rejects it.
-- Approval of a running access is an extension of kind 'holiday_approval' (new deadline =
-- access start + 30 days, router profile switched to the holiday profile). Approval of an access
-- that expired in the meantime is a reactivation in mode 'holiday_approval'.
\set ON_ERROR_STOP on
BEGIN;

ALTER TABLE public.registrations
  ADD COLUMN holiday_requested_at timestamp with time zone,
  ADD COLUMN holiday_decision text,
  ADD COLUMN holiday_decided_at timestamp with time zone,
  ADD COLUMN holiday_decided_by text,
  ADD CONSTRAINT registrations_holiday_decision_check CHECK ((
    ((holiday_decision IS NULL) AND (holiday_decided_at IS NULL) AND (holiday_decided_by IS NULL)) OR
    ((holiday_decision = ANY (ARRAY['approved'::text, 'rejected'::text])) AND (holiday_requested_at IS NOT NULL) AND
     (holiday_decided_at IS NOT NULL) AND (char_length(holiday_decided_by) >= 1) AND
     (char_length(holiday_decided_by) <= 256) AND (btrim(holiday_decided_by) <> ''::text))));

ALTER TABLE public.guest_access_extensions
  ADD COLUMN kind text DEFAULT 'extend'::text NOT NULL,
  ADD CONSTRAINT guest_access_extensions_kind_check CHECK ((kind = ANY (ARRAY['extend'::text, 'holiday_approval'::text]))),
  DROP CONSTRAINT guest_access_extensions_duration_hours_check,
  ADD CONSTRAINT guest_access_extensions_duration_hours_check CHECK ((
    ((kind = 'extend'::text) AND (duration_hours = ANY (ARRAY[24, 120, 240, 360, 480, 600, 720]))) OR
    ((kind = 'holiday_approval'::text) AND (duration_hours >= 1) AND (duration_hours <= 720))));

ALTER TABLE public.guest_access_reactivations
  DROP CONSTRAINT guest_access_reactivations_reactivation_mode_check,
  ADD CONSTRAINT guest_access_reactivations_reactivation_mode_check CHECK ((reactivation_mode = ANY (ARRAY['renew_expired'::text, 'resume_original'::text, 'holiday_approval'::text]))),
  DROP CONSTRAINT guest_access_reactivations_mode_deadline_check,
  ADD CONSTRAINT guest_access_reactivations_mode_deadline_check CHECK ((
    ((reactivation_mode = 'renew_expired'::text) AND (duration_hours IS NOT NULL) AND (previous_expires_at <= starts_at) AND
     (starts_at < (previous_expires_at + '10 days'::interval)) AND
     (new_expires_at = (starts_at + ((duration_hours)::double precision * '01:00:00'::interval)))) OR
    ((reactivation_mode = 'resume_original'::text) AND (duration_hours IS NULL) AND (starts_at < previous_expires_at) AND
     (new_expires_at = previous_expires_at)) OR
    ((reactivation_mode = 'holiday_approval'::text) AND (duration_hours IS NULL) AND (previous_expires_at <= starts_at) AND
     (starts_at < (previous_expires_at + '10 days'::interval)) AND (new_expires_at > starts_at) AND
     (new_expires_at <= (starts_at + '720:00:00'::interval)))));

COMMIT;
