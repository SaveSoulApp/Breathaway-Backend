/**
 * Moderation actions an administrator can take on a reported account while
 * resolving a `UserReport`.
 */
export enum UserModerationAction {
  NONE = 'NONE',
  SUSPEND = 'SUSPEND',
  BAN = 'BAN',
}
