import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AxiosError } from 'axios';

import { serializeError } from '@common/utils/error.utils';
import { maskPhoneNumber } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';

import {
  META_MARKETING_CAP_ERROR_CODE,
  TRANSIENT_META_SEND_ERROR_CODES,
  WhatsAppSendError,
  WhatsAppSendRetryKind,
} from '../whatsapp-delivery.errors';
import {
  IWhatsAppAdapter,
  WhatsAppSendPayload,
  WhatsAppSendResult,
  WhatsAppStatusResult,
} from './whatsapp-adapter.interface';

interface LiteAppMetaErrorPayload {
  httpStatus?: number;
  code?: number;
  subcode?: number;
  type?: string;
  title?: string;
  details?: string;
}

interface LiteAppSendResponseBody {
  success?: boolean;
  data?: {
    messageId?: string;
    status?: string;
    final?: boolean;
  };
  error?: string;
  code?: string;
  source?: string;
  meta?: LiteAppMetaErrorPayload;
}

interface LiteAppStatusResponseBody {
  success?: boolean;
  data?: {
    messageId?: string;
    sentAt?: string;
    status?: string;
    final?: boolean;
    at?: string;
    error?: {
      code?: number;
      title?: string;
      details?: string;
    };
  };
  error?: string;
  code?: string;
  source?: string;
}

const MAX_INLINE_RATE_LIMIT_RETRIES = 3;
const MAX_SINGLE_INLINE_RETRY_AFTER_SEC = 10;
const MAX_TOTAL_INLINE_WAIT_MS = 15_000;
const HTTP_TIMEOUT_MS = 10_000;

/**
 * WhatsApp transport adapter integrating with LiteApp plugin API.
 * - Send:   POST {LITEAPP_WHATSAPP_URL}/api/routes/plugins/whatsapp/send
 * - Status: GET  {LITEAPP_WHATSAPP_URL}/api/routes/plugins/whatsapp/send/status?messageId=<wamid>
 */
@Injectable()
export class LiteAppWhatsAppAdapter
  extends BaseService
  implements IWhatsAppAdapter
{
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
  ) {
    super(loggerService);

    const rawUrl =
      this.configService.get<string>('LITEAPP_WHATSAPP_URL') ||
      'https://www.liteapp.store';
    this.baseUrl = rawUrl.replace(/\/+$/, '');

    if (/^https?:\/\/liteapp\.store$/i.test(this.baseUrl)) {
      this.logger.warn(
        'LITEAPP_WHATSAPP_URL is missing www. — bare domain redirects drop the Authorization header and cause 401 failures',
        { baseUrl: this.baseUrl, step: 'init' },
      );
    }

    this.apiKey = this.configService.get<string>('LITEAPP_WHATSAPP_KEY') ?? '';
    if (!this.apiKey) {
      this.logger.warn(
        'LITEAPP_WHATSAPP_KEY is not configured — LiteApp WhatsApp dispatch will fail at runtime',
        { step: 'init' },
      );
    }
  }

  /**
   * Dispatches a single WhatsApp template message via LiteApp.
   *
   * Response contract:
   * - 200 OK: Meta accepted the message (`final: false` + `messageId`).
   * - 429 Too Many Requests: Retries inline up to 3 times honoring `Retry-After` within a
   *   bounded inline budget; throws `WhatsAppSendError` (`retryKind: 'RATE_LIMIT'`) if exhausted.
   * - Temporary Meta errors (`131000`, `131016`, `130429`, `131056`): Throws `WhatsAppSendError`
   *   (`retryKind: 'TRANSIENT_META'`).
   * - All other errors: Logged loudly and thrown as `WhatsAppSendError` (`retryKind: 'PERMANENT'`).
   */
  async send(payload: WhatsAppSendPayload): Promise<WhatsAppSendResult> {
    const effectiveApiKey = payload.apiKey?.trim() || this.apiKey;
    if (!effectiveApiKey) {
      this.logger.error(
        'Cannot send WhatsApp message: LITEAPP_WHATSAPP_KEY is not configured',
        {
          recipient: maskPhoneNumber(payload.to),
          template: payload.template,
          step: 'send',
        },
      );
      throw new WhatsAppSendError(
        '[LiteApp] Cannot send WhatsApp message: LITEAPP_WHATSAPP_KEY is not configured',
        {
          retryKind: 'PERMANENT',
          errorCode: 'missing_api_key',
          errorMessage: 'LITEAPP_WHATSAPP_KEY is not configured',
        },
      );
    }

    if (!payload.to) {
      this.logger.error(
        'Cannot send WhatsApp message: recipient phone number is missing',
        { template: payload.template, step: 'send' },
      );
      throw new WhatsAppSendError(
        '[LiteApp] Cannot send WhatsApp message: recipient phone number is missing',
        {
          retryKind: 'PERMANENT',
          errorCode: 'missing_recipient',
          errorMessage: 'Recipient phone number is missing',
        },
      );
    }

    const endpoint = `${this.baseUrl}/api/routes/plugins/whatsapp/send`;
    const requestBody: Record<string, unknown> = {
      to: payload.to,
      template: payload.template,
      language: payload.language ?? 'en',
      ...(payload.params ?? {}),
    };

    const headers = {
      Authorization: `Bearer ${effectiveApiKey}`,
      'Content-Type': 'application/json',
    };

    try {
      const data = await this.executePost(endpoint, requestBody, headers);
      return this.parseAcceptedSendResponse(data, payload);
    } catch (error) {
      if (error instanceof WhatsAppSendError) {
        throw error;
      }

      if (
        this.httpClient.isAxiosError(error) &&
        error.response?.status === 429
      ) {
        if (payload.skipRateLimitRetries) {
          throw new WhatsAppSendError(
            'LiteApp WhatsApp delivery failed: rate limited (429)',
            {
              retryKind: 'RATE_LIMIT',
              httpStatus: 429,
              errorCode: '429',
              errorMessage: 'Rate limited (429)',
            },
          );
        }

        return this.handleRateLimitRetries(
          endpoint,
          requestBody,
          headers,
          error,
          payload,
        );
      }

      this.logAndThrowSendError(error, payload);
    }
  }

  /**
   * Polls LiteApp for the delivery status of a previously accepted message ID.
   * URL-encodes `messageId` because `wamid` strings can end in `==`.
   */
  async getStatus(messageId: string): Promise<WhatsAppStatusResult> {
    if (!this.apiKey) {
      return {
        outcome: 'terminal_error',
        messageId,
        errorCode: 'missing_api_key',
        errorMessage: 'LITEAPP_WHATSAPP_KEY is not configured',
      };
    }

    if (!messageId || messageId.trim() === '') {
      return {
        outcome: 'terminal_error',
        messageId: messageId ?? '',
        errorCode: 'invalid_input',
        errorMessage: 'messageId is required',
      };
    }

    const endpoint = `${this.baseUrl}/api/routes/plugins/whatsapp/send/status?messageId=${encodeURIComponent(messageId)}`;
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
    };

    try {
      const response = await this.httpClient.get<LiteAppStatusResponseBody>(
        endpoint,
        {
          headers,
          timeout: HTTP_TIMEOUT_MS,
        },
      );

      return this.parseStatusResponse(messageId, response.data);
    } catch (error) {
      return this.classifyStatusCheckError(messageId, error);
    }
  }

  private async executePost(
    endpoint: string,
    body: Record<string, unknown>,
    headers: Record<string, string>,
  ): Promise<LiteAppSendResponseBody | undefined> {
    const response = await this.httpClient.post<LiteAppSendResponseBody>(
      endpoint,
      body,
      {
        headers,
        timeout: HTTP_TIMEOUT_MS,
      },
    );
    return response?.data;
  }

  private parseAcceptedSendResponse(
    body: LiteAppSendResponseBody | undefined,
    payload: WhatsAppSendPayload,
  ): WhatsAppSendResult {
    if (body && body.success === false) {
      const { retryKind, errorCode, errorMessage } = this.classifySendFailure(
        undefined,
        body,
        body.error ?? 'LiteApp returned success=false',
      );
      this.logger.error('LiteApp WhatsApp send returned failure payload', {
        recipient: maskPhoneNumber(payload.to),
        template: payload.template,
        errorCode,
        errorMessage,
        step: 'send_failed',
      });
      throw new WhatsAppSendError(
        `LiteApp WhatsApp delivery failed: ${errorMessage}`,
        { retryKind, errorCode, errorMessage },
      );
    }

    const messageId = body?.data?.messageId;
    const status = body?.data?.status ?? 'accepted';
    const final = body?.data?.final === true;

    this.logger.log('WhatsApp message accepted via LiteApp', {
      recipient: maskPhoneNumber(payload.to),
      template: payload.template,
      messageId,
      status,
      final,
      step: 'send_complete',
    });

    return { messageId, status, final };
  }

  /**
   * Handles HTTP 429 rate-limit responses from LiteApp with bounded inline retries using
   * `Retry-After` headers; defers to background retry (`WhatsAppSendError` with `RATE_LIMIT`)
   * immediately if the delay exceeds inline wait budgets.
   *
   * @param endpoint - LiteApp send endpoint URL.
   * @param body - Serialized request body.
   * @param headers - Request authentication and content headers.
   * @param initialError - Initial HTTP 429 Axios error.
   * @param payload - Original notification payload for logging/error context.
   * @returns Accepted `WhatsAppSendResult` if an inline retry succeeds.
   * @throws {WhatsAppSendError} When inline retry budgets are exhausted or deferred.
   */
  private async handleRateLimitRetries(
    endpoint: string,
    body: Record<string, unknown>,
    headers: Record<string, string>,
    initialError: AxiosError,
    payload: WhatsAppSendPayload,
  ): Promise<WhatsAppSendResult> {
    let lastError: unknown = initialError;
    let totalWaitedMs = 0;

    for (let attempt = 1; attempt <= MAX_INLINE_RATE_LIMIT_RETRIES; attempt++) {
      const axiosErr = this.httpClient.isAxiosError(lastError)
        ? lastError
        : undefined;
      const retryAfterSec = this.getRetryAfterSeconds(
        axiosErr?.response?.headers as Record<string, unknown> | undefined,
      );
      const waitMs = retryAfterSec * 1000;

      if (
        retryAfterSec > MAX_SINGLE_INLINE_RETRY_AFTER_SEC ||
        totalWaitedMs + waitMs > MAX_TOTAL_INLINE_WAIT_MS
      ) {
        this.logger.warn(
          'LiteApp 429 Retry-After exceeds inline wait budget; deferring to background retry',
          {
            recipient: maskPhoneNumber(payload.to),
            template: payload.template,
            attempt,
            retryAfterSec,
            step: 'rate_limit_deferred',
          },
        );
        throw new WhatsAppSendError(
          'LiteApp WhatsApp delivery failed on retry: rate limited (429)',
          {
            retryKind: 'RATE_LIMIT',
            httpStatus: 429,
            errorCode: '429',
            errorMessage: `Rate limited (Retry-After: ${retryAfterSec}s)`,
          },
        );
      }

      this.logger.warn(
        'Rate limited (429) by LiteApp WhatsApp API, retrying inline',
        {
          recipient: maskPhoneNumber(payload.to),
          template: payload.template,
          attempt,
          maxAttempts: MAX_INLINE_RATE_LIMIT_RETRIES,
          retryAfterSec,
          step: 'rate_limit_retry',
        },
      );

      await new Promise((resolve) => setTimeout(resolve, waitMs));
      totalWaitedMs += waitMs;

      try {
        const data = await this.executePost(endpoint, body, headers);
        const result = this.parseAcceptedSendResponse(data, payload);

        this.logger.log('WhatsApp message accepted via LiteApp on 429 retry', {
          recipient: maskPhoneNumber(payload.to),
          template: payload.template,
          attempt,
          messageId: result.messageId,
          step: 'send_retry_complete',
        });

        return result;
      } catch (retryError) {
        if (retryError instanceof WhatsAppSendError) {
          throw retryError;
        }
        lastError = retryError;
        if (
          !this.httpClient.isAxiosError(retryError) ||
          retryError.response?.status !== 429
        ) {
          this.logAndThrowSendError(retryError, payload);
        }
      }
    }

    this.logger.error('WhatsApp send failed after 429 rate limit retries', {
      recipient: maskPhoneNumber(payload.to),
      template: payload.template,
      attempts: MAX_INLINE_RATE_LIMIT_RETRIES,
      step: 'send_retry_failed',
      err: serializeError(lastError),
    });

    throw new WhatsAppSendError(
      `LiteApp WhatsApp delivery failed on retry: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
      {
        retryKind: 'RATE_LIMIT',
        httpStatus: 429,
        errorCode: '429',
        errorMessage:
          lastError instanceof Error ? lastError.message : String(lastError),
      },
    );
  }

  private logAndThrowSendError(
    error: unknown,
    payload: WhatsAppSendPayload,
  ): never {
    const isAxios = this.httpClient.isAxiosError(error);
    const status = isAxios ? error.response?.status : undefined;
    const responseData = isAxios
      ? (error.response?.data as LiteAppSendResponseBody | undefined)
      : undefined;
    const fallbackMessage =
      error instanceof Error ? error.message : String(error);

    const { retryKind, errorCode, errorMessage } = this.classifySendFailure(
      status,
      responseData,
      fallbackMessage,
    );

    this.logger.error('LiteApp WhatsApp message delivery failed', {
      recipient: maskPhoneNumber(payload.to),
      template: payload.template,
      status,
      liteAppCode: responseData?.code,
      metaCode: responseData?.meta?.code,
      retryKind,
      errorCode,
      step: 'send_failed',
      err: serializeError(error),
    });

    throw new WhatsAppSendError(
      `LiteApp WhatsApp delivery failed: ${errorMessage}`,
      {
        retryKind,
        httpStatus: status,
        errorCode,
        errorMessage,
      },
    );
  }

  /**
   * Maps LiteApp HTTP status codes and Meta error subcodes into `RATE_LIMIT`,
   * `TRANSIENT_META`, or `PERMANENT` retry classifications.
   *
   * @param httpStatus - HTTP status returned by LiteApp, if any.
   * @param body - Parsed LiteApp error response body, if available.
   * @param fallbackMessage - Error message fallback when response body lacks details.
   * @returns Classified `retryKind`, normalized `errorCode`, and sanitized `errorMessage`.
   */
  private classifySendFailure(
    httpStatus: number | undefined,
    body: LiteAppSendResponseBody | undefined,
    fallbackMessage: string,
  ): {
    retryKind: WhatsAppSendRetryKind;
    errorCode?: string;
    errorMessage: string;
  } {
    const metaCode = body?.meta?.code;
    const liteAppCode = body?.code;
    const errorMessage = body?.error ?? body?.meta?.title ?? fallbackMessage;

    if (httpStatus === 429 || liteAppCode === 'rate_limited') {
      return {
        retryKind: 'RATE_LIMIT',
        errorCode: '429',
        errorMessage,
      };
    }

    if (
      liteAppCode === 'meta_rejected' &&
      typeof metaCode === 'number' &&
      TRANSIENT_META_SEND_ERROR_CODES.has(metaCode)
    ) {
      return {
        retryKind: 'TRANSIENT_META',
        errorCode: String(metaCode),
        errorMessage,
      };
    }

    const errorCode =
      typeof metaCode === 'number'
        ? String(metaCode)
        : (liteAppCode ??
          (httpStatus !== undefined ? String(httpStatus) : undefined));

    return {
      retryKind: 'PERMANENT',
      errorCode,
      errorMessage,
    };
  }

  /**
   * Normalises LiteApp message status poll payloads (`sent`/`queued`, `delivered`/`read`,
   * `failed`, or unexpected terminal states) into a typed `WhatsAppStatusResult`.
   *
   * @param requestedMessageId - Provider message ID queried from LiteApp.
   * @param body - Raw status response payload from LiteApp.
   * @returns Discriminated status outcome (`pending`, `delivered`, `failed`, or `terminal_error`).
   */
  private parseStatusResponse(
    requestedMessageId: string,
    body: LiteAppStatusResponseBody | undefined,
  ): WhatsAppStatusResult {
    if (!body || body.success === false || !body.data) {
      return {
        outcome: 'terminal_error',
        messageId: requestedMessageId,
        errorCode: body?.code ?? 'invalid_response',
        errorMessage:
          body?.error ?? 'LiteApp status endpoint returned invalid response',
      };
    }

    const data = body.data;
    const messageId = data.messageId ?? requestedMessageId;
    const status = data.status ?? 'unknown';

    if (data.final !== true) {
      return {
        outcome: 'pending',
        messageId,
        status,
        sentAt: data.sentAt,
      };
    }

    if (status === 'delivered' || status === 'read') {
      return {
        outcome: 'delivered',
        messageId,
        status,
        sentAt: data.sentAt,
        at: data.at,
      };
    }

    if (status === 'failed') {
      const errorCode = data.error?.code;
      return {
        outcome: 'failed',
        messageId,
        status: 'failed',
        errorCode,
        errorTitle: data.error?.title,
        errorDetails: data.error?.details,
        retryable: errorCode === META_MARKETING_CAP_ERROR_CODE,
        sentAt: data.sentAt,
        at: data.at,
      };
    }

    return {
      outcome: 'terminal_error',
      messageId,
      errorCode: status,
      errorMessage: `Unexpected final status: ${status}`,
    };
  }

  /**
   * Classifies status-polling HTTP/network errors: treats network timeouts and 5xx responses
   * as transient (`pending` so the tracker polls again) and 4xx errors as `terminal_error`.
   *
   * @param messageId - Provider message ID being polled.
   * @param error - Caught Axios or network error.
   * @returns Status result indicating whether polling should continue or stop.
   */
  private classifyStatusCheckError(
    messageId: string,
    error: unknown,
  ): WhatsAppStatusResult {
    const isAxios = this.httpClient.isAxiosError(error);
    const httpStatus = isAxios ? error.response?.status : undefined;
    const body = isAxios
      ? (error.response?.data as LiteAppStatusResponseBody | undefined)
      : undefined;

    // Network errors, timeouts (no HTTP status), or HTTP 5xx -> keep polling later
    if (httpStatus === undefined || httpStatus >= 500) {
      this.logger.warn(
        'Transient error polling LiteApp WhatsApp status, will re-check later',
        {
          messageId,
          httpStatus,
          step: 'status_check_transient_error',
          err: serializeError(error),
        },
      );
      return {
        outcome: 'pending',
        messageId,
        status: 'status_check_error',
      };
    }

    const errorCode = body?.code ?? String(httpStatus);
    const errorMessage =
      body?.error ?? (error instanceof Error ? error.message : String(error));

    if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403) {
      this.logger.error(
        'Client/auth error polling LiteApp WhatsApp status — check API key or request format',
        {
          messageId,
          httpStatus,
          errorCode,
          errorMessage,
          step: 'status_check_auth_or_client_error',
        },
      );
    } else {
      this.logger.warn('Terminal error polling LiteApp WhatsApp status', {
        messageId,
        httpStatus,
        errorCode,
        errorMessage,
        step: 'status_check_terminal_error',
      });
    }

    return {
      outcome: 'terminal_error',
      messageId,
      httpStatus,
      errorCode,
      errorMessage,
    };
  }

  /**
   * Safely extracts and bounds retry delay from response headers.
   * Handles Axios headers with .get() method or case variations ('retry-after', 'Retry-After').
   */
  private getRetryAfterSeconds(headers?: Record<string, unknown>): number {
    if (!headers) {
      return 5;
    }

    const rawRetryAfter =
      (typeof (headers as { get?: (key: string) => unknown }).get === 'function'
        ? (headers as { get: (key: string) => unknown }).get('retry-after')
        : undefined) ??
      headers['retry-after'] ??
      headers['Retry-After'];

    if (
      typeof rawRetryAfter === 'string' ||
      typeof rawRetryAfter === 'number'
    ) {
      const parsed = parseInt(String(rawRetryAfter), 10);
      if (!isNaN(parsed) && parsed >= 0) {
        return parsed;
      }
    }

    return 5;
  }
}
