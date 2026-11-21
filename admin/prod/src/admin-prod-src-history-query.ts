// QR redemption is not the same as a currently valid WLAN entitlement.
// Registration/router expiry and permanent revocation take precedence over QR state.
export const historyQuery = `
WITH history AS (
  SELECT DISTINCT ON (h.history_id) h.*,
    COALESCE(q.consumed_registration_id,h.registration_id) AS effective_registration_id,
    COALESCE(h.full_name,r.full_name) AS effective_full_name,
    COALESCE(h.email,r.email) AS effective_email,
    COALESCE(h.phone,r.phone) AS effective_phone,
    r.holiday_requested_at,r.holiday_decision,r.is_holiday_guest AS registration_is_holiday_guest,
    expiry.deadline AS effective_access_expires_at,
    CASE WHEN sms.id IS NULL THEN NULL ELSE jsonb_build_object(
      'challengeId', sms.id,
      'deviceId', sms.device_id,
      'status', CASE WHEN sms.status='pending' AND sms.expires_at<=now()
        THEN 'expired' ELSE sms.status END,
      'dispatchStatus', sms.dispatch_status,
      'expiresAt', sms.expires_at,
      'attemptsRemaining', GREATEST(0, sms.max_attempts-sms.attempt_count),
      'purpose', sms.purpose
    ) END AS sms_challenge,
    CASE WHEN r.registration_method='sms' THEN sms.expires_at
      ELSE h.expires_at END AS effective_confirmation_expires_at,
    CASE
      WHEN r.id IS NOT NULL AND operation.requested_by='system:expiry-cleanup' THEN 'expired'
      WHEN r.id IS NOT NULL AND (r.access_revoked_at IS NOT NULL OR r.status='cancelled') THEN 'revoked'
      WHEN r.id IS NOT NULL AND expiry.deadline<=now() THEN 'expired'
      WHEN r.id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.hotspot_logins login
        WHERE login.registration_id=r.id AND login.active=true AND login.ends_at>now()
      ) THEN 'active'
      WHEN r.id IS NOT NULL AND (r.verified_at IS NOT NULL OR r.status='verified') THEN 'verified'
      WHEN r.registration_method='sms' AND
        (sms.status='expired' OR (sms.status='pending' AND sms.expires_at<=now())) THEN 'expired'
      WHEN r.registration_method='sms' AND
        (sms.status IN ('locked','cancelled') OR sms.dispatch_status='rejected') THEN 'failed'
      WHEN r.id IS NOT NULL THEN 'pending'
      WHEN h.token_status='revoked' AND h.replacement_token_id IS NOT NULL THEN 'replaced'
      WHEN h.token_status IN ('available','reserved','consumed','failed')
        AND GREATEST(q.expires_at,q.reservation_expires_at)<=now() THEN 'expired'
      ELSE h.token_status
    END AS effective_token_status
  FROM guest_portal_admin.unified_history h
  LEFT JOIN public.qr_access_tokens q ON q.id=h.token_id
  LEFT JOIN public.registrations r ON r.id=COALESCE(q.consumed_registration_id,h.registration_id)
  LEFT JOIN public.guest_access_operations operation ON operation.id=r.access_revocation_operation_id
  LEFT JOIN LATERAL (
    SELECT c.id,c.device_id,c.status,c.dispatch_status,c.expires_at,c.attempt_count,c.max_attempts,c.purpose
    FROM public.sms_otp_challenges c
    WHERE r.registration_method='sms' AND c.registration_id=r.id
    ORDER BY c.created_at DESC,c.id DESC LIMIT 1
  ) sms ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(GREATEST(r.expires_at,
      (SELECT MAX(login.ends_at) FROM public.hotspot_logins login WHERE login.registration_id=r.id)
    ),r.verified_at+make_interval(hours=>r.access_duration_hours),
      (SELECT MAX(otp.expires_at) FROM public.email_otps otp WHERE otp.registration_id=r.id)) AS deadline
  ) expiry ON true
  ORDER BY h.history_id,h.pairing_created_at DESC NULLS LAST,h.claimed_device_id DESC NULLS LAST
)
`;
