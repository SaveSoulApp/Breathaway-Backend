/**
 * Supported transactional email templates.
 *
 * NOTE: Any addition or modification here MUST be coordinated with
 * `EMAIL_TEMPLATE_MAP` (`src/modules/notifications/email/email-template.registry.ts`)
 * and its placeholder metadata used by `StatusService`.
 */
export enum EmailType {
  WELCOME = 'WELCOME',
  LIKE_SENT = 'LIKE_SENT',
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
  DSAR_EXPORT_READY = 'DSAR_EXPORT_READY',
  EMAIL_VERIFICATION_OTP = 'EMAIL_VERIFICATION_OTP',
}
