/** Meta error code indicating per-user marketing frequency / healthy ecosystem cap. */
export const META_MARKETING_CAP_ERROR_CODE = 131049;

/**
 * Temporary Meta error codes at send time that justify a single short delayed retry.
 * - 131000: Something went wrong on Meta's side
 * - 131016: Service temporarily unavailable at Meta
 * - 130429: Rate limit hit at Meta
 * - 131056: Pair rate limit hit (too many messages to same user too quickly)
 */
export const TRANSIENT_META_SEND_ERROR_CODES: ReadonlySet<number> = new Set([
  131000, 131016, 130429, 131056,
]);

export type WhatsAppSendRetryKind =
  | 'RATE_LIMIT'
  | 'TRANSIENT_META'
  | 'PERMANENT';

export interface WhatsAppSendErrorOptions {
  retryKind: WhatsAppSendRetryKind;
  httpStatus?: number;
  errorCode?: string;
  errorMessage: string;
}

/**
 * Structured error thrown by WhatsApp transport adapters so upstream orchestration
 * can distinguish rate-limit (`429`), transient Meta send errors, and permanent refusals.
 */
export class WhatsAppSendError extends Error {
  readonly retryKind: WhatsAppSendRetryKind;
  readonly httpStatus?: number;
  readonly errorCode?: string;

  constructor(message: string, options: WhatsAppSendErrorOptions) {
    super(message);
    this.name = 'WhatsAppSendError';
    this.retryKind = options.retryKind;
    this.httpStatus = options.httpStatus;
    this.errorCode = options.errorCode;
  }
}
