/**
 * Domain event types that can trigger customer-facing notifications.
 *
 * Stored as varchar strings in PostgreSQL to allow new notification types
 * to be added in code without requiring database schema DDL migrations.
 *
 * NOTE: WhatsApp-enabled types must stay coordinated with `WHATSAPP_TEMPLATE_MAP`
 * (`src/modules/notifications/whatsapp/whatsapp-template.registry.ts`) and its
 * placeholder schemas exposed by `StatusService`.
 */
export enum NotificationType {
  WELCOME = 'WELCOME',
  LIKE_SENT = 'LIKE_SENT',
  LIKE_RECEIVED = 'LIKE_RECEIVED',
  LIKE_RECEIVED_WITH_HINT = 'LIKE_RECEIVED_WITH_HINT',
  NEW_MATCH = 'NEW_MATCH',
  NEW_MESSAGE = 'NEW_MESSAGE',
  CREDIT_UPDATE = 'CREDIT_UPDATE',
  CREDITS_PURCHASED = 'CREDITS_PURCHASED',
  SYSTEM_ALERT = 'SYSTEM_ALERT',
  BUNDLE_EXPIRY_WARNING = 'BUNDLE_EXPIRY_WARNING',
  LIKES_EXPIRED = 'LIKES_EXPIRED',
  IDENTITY_ADDED = 'IDENTITY_ADDED',
  IDENTITY_REMOVED = 'IDENTITY_REMOVED',
  CREDITS_USED = 'CREDITS_USED',
  DEVICE_ADDED = 'DEVICE_ADDED',
  LIKE_WITHDRAWN = 'LIKE_WITHDRAWN',
  PAYMENT_COMPLETED = 'PAYMENT_COMPLETED',
  PAYMENT_REFUNDED = 'PAYMENT_REFUNDED',
  PAYMENT_DISPUTED = 'PAYMENT_DISPUTED',
  PAYMENT_DISPUTE_RESOLVED = 'PAYMENT_DISPUTE_RESOLVED',
  ACCOUNT_DISPUTE_HOLD = 'ACCOUNT_DISPUTE_HOLD',
  MATCH_ENDED_NEUTRAL = 'MATCH_ENDED_NEUTRAL',
  DSAR_EXPORT_READY = 'DSAR_EXPORT_READY',
  LEGAL_POLICY_UPDATE = 'LEGAL_POLICY_UPDATE',
}
