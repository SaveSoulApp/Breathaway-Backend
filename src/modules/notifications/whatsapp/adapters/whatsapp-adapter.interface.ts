/**
 * Payload contract for WhatsApp messages passed to WhatsApp transport adapters.
 */
export interface WhatsAppSendPayload {
  /**
   * Recipient phone number in ITU-T E.164 digits-only format without the leading "+"
   * Example: "919876543210"
   */
  to: string;

  /**
   * Approved Meta template name
   * Example: "breathaway_new_match"
   */
  template: string;

  /**
   * Template language code (defaults to "en")
   */
  language?: string;

  /**
   * Optional custom parameters/variables for template buttons or body variables.
   * Spread as top-level fields alongside `to`, `template`, and `language`.
   * Example: { variables: ["Priya"], buttonUrlVariable: "matches" }
   */
  params?: Record<string, unknown>;

  /**
   * Optional per-call API key override (used by admin verification endpoints
   * to test live Secret Manager credentials without restarting the container).
   */
  apiKey?: string;

  /**
   * When true, skips inline HTTP 429 retry sleeps and fails fast with
   * `WhatsAppSendError` (`retryKind: 'RATE_LIMIT'`). Used by interactive admin checks.
   */
  skipRateLimitRetries?: boolean;
}

/**
 * Result returned when a WhatsApp template send request is accepted by the transport.
 */
export interface WhatsAppSendResult {
  messageId?: string;
  status: string;
  final: boolean;
}

/**
 * Normalized outcome returned when polling delivery status for a previously accepted `messageId`.
 */
export type WhatsAppStatusResult =
  | {
      outcome: 'delivered';
      messageId: string;
      status: 'delivered' | 'read';
      sentAt?: string;
      at?: string;
    }
  | {
      outcome: 'pending';
      messageId: string;
      status: string;
      sentAt?: string;
    }
  | {
      outcome: 'failed';
      messageId: string;
      status: 'failed';
      errorCode?: number;
      errorTitle?: string;
      errorDetails?: string;
      retryable: boolean;
      sentAt?: string;
      at?: string;
    }
  | {
      outcome: 'terminal_error';
      messageId: string;
      httpStatus?: number;
      errorCode?: string;
      errorMessage: string;
    };

/**
 * Contract every WhatsApp transport adapter must fulfill.
 * Adapters are responsible only for the transport layer, delegating
 * business logic, deduplication, and phone resolution upstream.
 */
export interface IWhatsAppAdapter {
  /**
   * Sends a single WhatsApp template message via the underlying transport.
   *
   * @param payload - Recipient phone number, template name, language, and parameters.
   * @returns Acceptance metadata including `messageId` and `final` flag.
   */
  send(payload: WhatsAppSendPayload): Promise<WhatsAppSendResult>;

  /**
   * Polls delivery status for a previously accepted message ID.
   *
   * @param messageId - Provider message ID (e.g., `wamid...`) returned by `send`.
   */
  getStatus(messageId: string): Promise<WhatsAppStatusResult>;
}

/** DI injection token for the active WhatsApp adapter */
export const WHATSAPP_ADAPTER_TOKEN = 'WHATSAPP_ADAPTER_TOKEN';
