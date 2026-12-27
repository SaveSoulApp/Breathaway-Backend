/**
 * Supported transactional email providers selectable during admin status verification.
 */
export enum EmailVerificationProvider {
  RESEND = 'resend',
  BREVO = 'brevo',
  MAILGUN = 'mailgun',
  SENDGRID = 'sendgrid',
}
