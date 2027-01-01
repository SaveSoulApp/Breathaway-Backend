import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import FormData from 'form-data';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';

import {
  EmailPayload,
  EmailSendResult,
  IEmailAdapter,
} from './email-adapter.interface';
import { buildEmailDeliveryError } from './email-error.util';

/** Default to the US Mailgun API endpoint; override via MAILGUN_HOST for EU. */
const DEFAULT_MAILGUN_HOST = 'api.mailgun.net';

/**
 * Mailgun HTTP REST email adapter (`POST /v3/{domain}/messages`) submitting multipart
 * form payloads through `HttpClientService`.
 */
@Injectable()
export class MailgunEmailAdapter extends BaseService implements IEmailAdapter {
  private readonly apiKey: string;
  private readonly domain: string;
  private readonly apiBaseUrl: string;
  private readonly fromAddress: string;
  private readonly fromName: string;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
  ) {
    super(loggerService);

    this.apiKey = this.configService.get<string>('MAILGUN_API_KEY') ?? '';
    this.domain = this.configService.get<string>('MAILGUN_DOMAIN') ?? '';

    if (!this.apiKey) {
      this.logger.warn(
        'MAILGUN_API_KEY is not configured — Mailgun adapter will fail at send time',
      );
    }

    if (!this.domain) {
      this.logger.warn(
        'MAILGUN_DOMAIN is not configured — Mailgun adapter will fail at send time',
      );
    }

    const host =
      this.configService.get<string>('MAILGUN_HOST') ?? DEFAULT_MAILGUN_HOST;

    // Mailgun REST endpoint: POST /v3/{domain}/messages
    this.apiBaseUrl = `https://${host}/v3/${this.domain}`;

    this.fromAddress =
      this.configService.get<string>('EMAIL_FROM_ADDRESS') ?? '';
    if (!this.fromAddress) {
      this.logger.warn(
        'EMAIL_FROM_ADDRESS is not configured — Mailgun adapter will fall back to an empty sender',
      );
    }

    this.fromName =
      this.configService.get<string>('EMAIL_FROM_NAME') ?? 'BreathAway';
  }

  /**
   * Sends a rendered HTML email via Mailgun's multipart messages API.
   *
   * @param payload - Normalized recipient, sender override, subject, and HTML body.
   */
  async send(payload: EmailPayload): Promise<EmailSendResult> {
    if (!payload.to) {
      throw new Error(
        '[Mailgun] Cannot send email: recipient address is missing',
      );
    }

    if (!payload.html) {
      throw new Error(
        '[Mailgun] Cannot send email: html body is missing or empty',
      );
    }

    const effectiveApiKey = payload.apiKeyOverride?.trim() || this.apiKey;
    if (!effectiveApiKey) {
      throw new Error(
        '[Mailgun] Cannot send email: MAILGUN_API_KEY is not configured',
      );
    }

    if (!this.domain) {
      throw new Error(
        '[Mailgun] Cannot send email: MAILGUN_DOMAIN is not configured',
      );
    }

    const senderEmail = payload.from ?? this.fromAddress;
    if (!senderEmail) {
      throw new Error(
        '[Mailgun] Cannot send email: sender address is missing. Configure EMAIL_FROM_ADDRESS.',
      );
    }

    const from = `${payload.fromName ?? this.fromName} <${senderEmail}>`;

    // Mailgun's /messages endpoint accepts multipart/form-data
    const form = new FormData();
    form.append('from', from);
    form.append('to', payload.to);
    form.append('subject', payload.subject);
    form.append('html', payload.html);
    if (payload.headers) {
      for (const [headerName, headerValue] of Object.entries(payload.headers)) {
        form.append(`h:${headerName}`, headerValue);
      }
    }

    try {
      const response = await this.httpClient.post<{ id?: string }>(
        `${this.apiBaseUrl}/messages`,
        form,
        {
          auth: {
            // Mailgun uses HTTP Basic Auth with literal string "api" as the username
            username: 'api',
            password: effectiveApiKey,
          },
          headers: form.getHeaders(),
          ...(payload.timeoutMs !== undefined
            ? { timeout: payload.timeoutMs }
            : {}),
        },
      );

      this.logger.log('Email sent successfully', {
        provider: 'mailgun',
        step: 'complete',
      });

      return {
        messageId: response?.data?.id,
        httpStatus: response?.status,
        fromAddress: senderEmail,
      };
    } catch (error) {
      this.logger.error('Email send failed', {
        provider: 'mailgun',
        step: 'send',
        err: serializeError(error),
      });
      throw buildEmailDeliveryError(error, senderEmail);
    }
  }
}
