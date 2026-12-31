-- Migration: 20261230233000_enable_rls_admin_and_report_tables
-- Purpose: Defense-in-depth — enable Row Level Security (default-deny for anon/authenticated)
-- on AdminUser, AdminTotpBackupCode, and UserReport tables added after 20261217000000.

DO $$
DECLARE
  tbl text;
  restricted_tables text[] := ARRAY[
    'AdminUser',
    'AdminTotpBackupCode',
    'UserReport'
  ];
BEGIN
  FOREACH tbl IN ARRAY restricted_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    END IF;
  END LOOP;
END;
$$;
