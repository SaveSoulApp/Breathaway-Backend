-- Migration: 20261217000000_lockdown_public_rls_and_blocks
-- Purpose: Lock down PostgREST/Realtime exposure across public schema, column-scope ChatRoom SELECT,
-- and enforce active block & soft-delete filtering in ChatRoom and Message RLS policies.

-- 1. Strip default public schema grants and revoke all table/sequence/function access from anon & authenticated
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM anon, authenticated, PUBLIC;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon, authenticated, PUBLIC;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, PUBLIC;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated, PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated, PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM anon, authenticated, PUBLIC;

-- 2. Defense-in-depth: enable RLS with default-deny on all 25 non-chat backend tables in public
DO $$
DECLARE
  tbl text;
  non_chat_tables text[] := ARRAY[
    'User',
    'UserProfile',
    'AuthCredential',
    'Identity',
    'Like',
    'Match',
    'Block',
    'Device',
    'UserSession',
    'CreditLedger',
    'NotificationPreference',
    'ConsentLedger',
    'LegalDocumentVersion',
    'UserLegalConsent',
    'Transaction',
    'PaymentOrder',
    'PaymentGatewayRoute',
    'SubscriptionPlan',
    'SubscriptionPlanPrice',
    'SubscriptionPlanPriceHistory',
    'UserSubscription',
    'SubscriptionEvent',
    'Notification',
    'DsarExport',
    'WhatsAppDeliveryTracker'
  ];
BEGIN
  FOREACH tbl IN ARRAY non_chat_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    END IF;
  END LOOP;
END;
$$;

-- 3. Narrow SECURITY DEFINER helper so authenticated RLS policies can check Block and User soft-delete
-- state without holding direct SELECT privileges on public."Block" or public."User".
CREATE OR REPLACE FUNCTION public.can_access_chat_room(
  p_user_one_id text,
  p_user_two_id text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid text := NULLIF((SELECT auth.jwt()) ->> 'sub', '');
BEGIN
  IF v_uid IS NULL OR (v_uid <> p_user_one_id AND v_uid <> p_user_two_id) THEN
    RETURN false;
  END IF;

  IF to_regclass('public."User"') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public."User" u
      WHERE u.id IN (p_user_one_id, p_user_two_id)
        AND u."deletedAt" IS NOT NULL
    ) THEN
      RETURN false;
    END IF;
  END IF;

  IF to_regclass('public."Block"') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public."Block" b
      WHERE b."deletedAt" IS NULL
        AND (
          (b."blockerUserId" = p_user_one_id AND b."blockedUserId" = p_user_two_id)
          OR (b."blockerUserId" = p_user_two_id AND b."blockedUserId" = p_user_one_id)
        )
    ) THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.can_access_chat_room(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_chat_room(text, text) TO authenticated;

-- 4. Grant minimal USAGE and column-scoped SELECT needed for Supabase Realtime ChatRoom/Message listeners
-- Excludes "wrappedRoomKey" and "roomKeyId" from ChatRoom to prevent direct PostgREST key-wrapping exposure.
GRANT USAGE ON SCHEMA public TO authenticated, service_role;

GRANT ALL ON TABLE public."ChatRoom" TO service_role;
GRANT ALL ON TABLE public."Message" TO service_role;

GRANT SELECT (id, "userOneId", "userTwoId", "createdAt", "updatedAt")
  ON TABLE public."ChatRoom"
  TO authenticated;

GRANT SELECT
  ON TABLE public."Message"
  TO authenticated;

-- 5. Replace permissive participant-only RLS policies with block- and soft-delete-aware policies
DROP POLICY IF EXISTS "Users can read their own chat rooms" ON public."ChatRoom";
DROP POLICY IF EXISTS "Participants can view their chat rooms" ON public."ChatRoom";
CREATE POLICY "Participants can view their chat rooms"
  ON public."ChatRoom"
  FOR SELECT
  TO authenticated
  USING (public.can_access_chat_room("userOneId", "userTwoId"));

DROP POLICY IF EXISTS "Users can read messages in their chat rooms" ON public."Message";
DROP POLICY IF EXISTS "Participants can view messages in their chat rooms" ON public."Message";
-- PostgreSQL enforces security_barrier semantics on RLS policy predicates by default,
-- preventing non-LEAKPROOF caller expressions from bypassing access checks.
-- `public."Message"` uses hard deletion (no `deletedAt` column) and joins `ChatRoom(id)` PK via `(roomId)`.
CREATE POLICY "Participants can view messages in their chat rooms"
  ON public."Message"
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public."ChatRoom" r
      WHERE r.id = "Message"."roomId"
        AND public.can_access_chat_room(r."userOneId", r."userTwoId")
    )
  );
