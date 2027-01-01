-- ══════════════════════════════════════════════════════════════════
-- BreathAway: Consolidated Supabase Realtime, RLS Lockdown & Chat RPCs
--
-- Consolidated from:
--   - 20261026133609_chat_realtime_setup.sql
--   - 20261217000000_lockdown_public_rls_and_blocks.sql
--   - 20261230233000_enable_rls_admin_and_report_tables.sql
--   - 20261231000000_add_chat_room_previews_rpc.sql
--   - 20270101000000_add_chat_timeline_metadata_rpc.sql
--   + RLS enablement for PaymentRefund, PaymentDispute, PaymentOrderEvent
--
-- ⚠️  DO NOT add CREATE TABLE / ALTER TABLE column DDL here.
--     All table DDL is owned by Prisma (prisma/migrations/).
--     Prisma migrations MUST run before applying this script.
-- ══════════════════════════════════════════════════════════════════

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

-- Ensure future tables created in public inherit service_role grants automatically.
-- Do NOT grant default SELECT to authenticated; Realtime/client-readable tables must opt in explicitly with RLS.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;

-- 2. Defense-in-depth: enable RLS with default-deny on all 31 non-chat backend tables in public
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
    'PaymentRefund',
    'PaymentDispute',
    'PaymentOrderEvent',
    'PaymentGatewayRoute',
    'SubscriptionPlan',
    'SubscriptionPlanPrice',
    'SubscriptionPlanPriceHistory',
    'UserSubscription',
    'SubscriptionEvent',
    'Notification',
    'DsarExport',
    'WhatsAppDeliveryTracker',
    'AdminUser',
    'AdminTotpBackupCode',
    'UserReport'
  ];
BEGIN
  FOREACH tbl IN ARRAY non_chat_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    END IF;
  END LOOP;
END;
$$;

-- 3. Wire ChatRoom and Message into Supabase Realtime logical replication & enable RLS
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'ChatRoom'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public."ChatRoom";
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'Message'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public."Message";
  END IF;
END $$;

ALTER TABLE public."ChatRoom" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Message" ENABLE ROW LEVEL SECURITY;

-- 4. Narrow SECURITY DEFINER helper so authenticated RLS policies can check Block and User soft-delete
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

-- 5. Grant minimal USAGE and column-scoped SELECT needed for Supabase Realtime ChatRoom/Message listeners
-- In PostgreSQL, table-level grants are evaluated before RLS policies.
-- Even with BYPASSRLS, service_role requires table-level grants to execute PostgREST queries.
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

-- 6. Block- and soft-delete-aware RLS policies for ChatRoom and Message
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

-- 7. Single-round-trip RPC for per-room unread counts and latest message previews
-- used by ChatsService.getRooms(), restricted strictly to backend service_role.
CREATE OR REPLACE FUNCTION public.get_room_previews(
  p_user_id text,
  p_room_ids uuid[]
)
RETURNS TABLE (
  "roomId" uuid,
  "unreadCount" bigint,
  "lastMessageId" uuid,
  "lastMessageSenderId" text,
  "lastMessageContent" text,
  "lastMessageCreatedAt" timestamptz,
  "lastMessageReadAt" timestamptz
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT
    r.id AS "roomId",
    COALESCE(u.unread_count, 0)::bigint AS "unreadCount",
    lm.id AS "lastMessageId",
    lm."senderId" AS "lastMessageSenderId",
    lm.content AS "lastMessageContent",
    lm."createdAt" AS "lastMessageCreatedAt",
    lm."readAt" AS "lastMessageReadAt"
  FROM unnest(p_room_ids) AS r(id)
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS unread_count
    FROM public."Message" m
    WHERE m."roomId" = r.id
      AND m."senderId" <> p_user_id
      AND m."readAt" IS NULL
  ) u ON true
  LEFT JOIN LATERAL (
    SELECT m.id, m."senderId", m.content, m."createdAt", m."readAt"
    FROM public."Message" m
    WHERE m."roomId" = r.id
    ORDER BY m."createdAt" DESC
    LIMIT 1
  ) lm ON true;
$$;

REVOKE ALL ON FUNCTION public.get_room_previews(text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_room_previews(text, uuid[]) TO service_role;

-- 8. Single-round-trip metadata-only RPC for Admin Customer Journey Timeline
-- used by ChatsService.getChatTimelineMetadata(), restricted strictly to backend service_role.
-- Never reads wrappedRoomKey or Message.content.
CREATE OR REPLACE FUNCTION public.get_user_chat_timeline_metadata(
  p_user_id text
)
RETURNS TABLE (
  "roomId" uuid,
  "userOneId" text,
  "userTwoId" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "firstMessageSentAt" timestamptz,
  "firstMessageSentId" uuid,
  "firstMessageReceivedAt" timestamptz,
  "firstMessageReceivedId" uuid,
  "sentCount" bigint,
  "receivedCount" bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT
    r.id AS "roomId",
    r."userOneId" AS "userOneId",
    r."userTwoId" AS "userTwoId",
    r."createdAt" AS "createdAt",
    r."updatedAt" AS "updatedAt",
    fs."createdAt" AS "firstMessageSentAt",
    fs.id AS "firstMessageSentId",
    fr."createdAt" AS "firstMessageReceivedAt",
    fr.id AS "firstMessageReceivedId",
    COALESCE(sc.cnt, 0)::bigint AS "sentCount",
    COALESCE(rc.cnt, 0)::bigint AS "receivedCount"
  FROM public."ChatRoom" r
  LEFT JOIN LATERAL (
    SELECT m.id, m."createdAt"
    FROM public."Message" m
    WHERE m."roomId" = r.id
      AND m."senderId" = p_user_id
    ORDER BY m."createdAt" ASC
    LIMIT 1
  ) fs ON true
  LEFT JOIN LATERAL (
    SELECT m.id, m."createdAt"
    FROM public."Message" m
    WHERE m."roomId" = r.id
      AND m."senderId" <> p_user_id
    ORDER BY m."createdAt" ASC
    LIMIT 1
  ) fr ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS cnt
    FROM public."Message" m
    WHERE m."roomId" = r.id
      AND m."senderId" = p_user_id
  ) sc ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS cnt
    FROM public."Message" m
    WHERE m."roomId" = r.id
      AND m."senderId" <> p_user_id
  ) rc ON true
  WHERE r."userOneId" = p_user_id
     OR r."userTwoId" = p_user_id;
$$;

REVOKE ALL ON FUNCTION public.get_user_chat_timeline_metadata(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_chat_timeline_metadata(text) TO service_role;
