-- Migration: 20261231000000_add_chat_room_previews_rpc
-- Purpose: Single-round-trip RPC for per-room unread counts and latest message previews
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
