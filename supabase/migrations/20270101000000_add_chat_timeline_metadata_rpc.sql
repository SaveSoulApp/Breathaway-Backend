-- Migration: 20270101000000_add_chat_timeline_metadata_rpc
-- Purpose: Single-round-trip metadata-only RPC for Admin Customer Journey Timeline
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
