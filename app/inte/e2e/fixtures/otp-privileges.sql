DO $$ BEGIN
 IF EXISTS (SELECT FROM (VALUES ('public.email_otp_security_budgets'),('public.sms_otp_security_budgets')) t(tbl) CROSS JOIN (VALUES ('used'),('expires_at'),('budget_key')) c(col) WHERE has_column_privilege('guest_portal_app_runtime',tbl,col,'UPDATE') IS DISTINCT FROM (col <> 'budget_key')) THEN RAISE EXCEPTION 'Unexpected OTP update privileges'; END IF;
END $$;
