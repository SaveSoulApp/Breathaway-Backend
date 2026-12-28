/**
 * Domain separation Additional Authenticated Data (AAD) tags for AES-256-GCM ciphertexts.
 * Binding each ciphertext to its column/purpose prevents cross-column and cross-table
 * ciphertext substitution attacks (`CWE-345` / `CWE-327`).
 */
export const CRYPTO_AAD = {
  USER_PROFILE_FIRST_NAME: 'UserProfile.firstName',
  USER_PROFILE_LAST_NAME: 'UserProfile.lastName',
  LIKE_LABEL: 'Like.label',
  WHATSAPP_TRACKER_PHONE: 'WhatsAppDeliveryTracker.recipientPhone',
  WHATSAPP_TRACKER_PARAMS: 'WhatsAppDeliveryTracker.params',
  DSAR_PASSPHRASE: 'DsarExport.passphrase',
  IDENTITY_PUBLIC_VALUE: 'Identity.publicValue',
  IDENTITY_PLATFORM_ID: 'Identity.platformId',
  ADMIN_TOTP_SECRET: 'AdminTotp.secret',
} as const;

export type CryptoAadContext = (typeof CRYPTO_AAD)[keyof typeof CRYPTO_AAD];
