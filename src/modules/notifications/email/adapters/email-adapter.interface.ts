/**
 * Supported transactional email transport provider identifiers.
 */
export type EmailProviderName = 'resend' | 'brevo' | 'mailgun' | 'sendgrid';

/**
 * Contract every email adapter must fulfil.
 * Adapters are responsible ONLY for transport — rendering happens upstream in EmailService.
 */
export interface EmailPayload {
  /** Resolved recipient email address */
  to: string;
  /** Rendered subject line (Handlebars already applied) */
  subject: string;
  /** Fully rendered HTML body (layout + content) */
  html: string;
  /** Override sender address; falls back to EMAIL_FROM_ADDRESS env var */
  from?: string;
  /** Override sender display name; falls back to EMAIL_FROM_NAME env var */
  fromName?: string;
  /** Optional per-call API key override (used by admin verification checks) */
  apiKeyOverride?: string;
  /** Optional per-call HTTP timeout override in milliseconds */
  timeoutMs?: number;
  /** Optional custom MIME headers (e.g. List-Unsubscribe, List-Unsubscribe-Post) */
  headers?: Record<string, string>;
}

/**
 * Optional metadata returned by email adapters upon provider acceptance.
 */
export interface EmailSendResult {
  messageId?: string;
  httpStatus?: number;
  fromAddress?: string;
}

export interface IEmailAdapter {
  /**
   * Sends a single email message via the underlying transport.
   * Throws on unrecoverable delivery failure so callers can decide on retry strategy.
   */
  send(payload: EmailPayload): Promise<EmailSendResult | void>;
}

/** DI injection token for the active email adapter */
export const EMAIL_ADAPTER_TOKEN = 'EMAIL_ADAPTER_TOKEN';
