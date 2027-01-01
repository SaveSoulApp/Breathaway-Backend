import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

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

/**
 * Brevo (Sendinblue) HTTP REST email adapter (`POST /v3/smtp/email`) routed through
 * `HttpClientService` for bounded timeouts and Cloud Trace header propagation.
 */
@Injectable()
export class BrevoEmailAdapter extends BaseService implements IEmailAdapter {
  private readonly apiKey: string;
  private readonly fromAddress: string;
  private readonly fromName: string;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
  ) {
    super(loggerService);

    this.apiKey = this.configService.get<string>('BREVO_API_KEY') ?? '';
    if (!this.apiKey) {
      this.logger.warn(
        'BREVO_API_KEY is not configured — Brevo adapter will fail at send time',
      );
    }

    this.fromAddress =
      this.configService.get<string>('EMAIL_FROM_ADDRESS') ?? '';
    if (!this.fromAddress) {
      this.logger.warn(
        'EMAIL_FROM_ADDRESS is not configured — Brevo adapter will fail at send time',
      );
    }

    this.fromName =
      this.configService.get<string>('EMAIL_FROM_NAME') ?? 'BreathAway';
  }

  /**
   * Sends a rendered HTML email via Brevo's transactional SMTP HTTP API.
   *
   * @param payload - Normalized recipient, sender override, subject, and HTML body.
   */
  async send(payload: EmailPayload): Promise<EmailSendResult> {
    const effectiveApiKey = payload.apiKeyOverride?.trim() || this.apiKey;
    if (!effectiveApiKey) {
      throw new Error(
        '[Brevo] Cannot send email: BREVO_API_KEY is not configured',
      );
    }

    if (!payload.to) {
      throw new Error(
        '[Brevo] Cannot send email: recipient address is missing',
      );
    }

    const senderEmail = payload.from ?? this.fromAddress;
    if (!senderEmail) {
      throw new Error(
        '[Brevo] Cannot send email: sender address is missing. Configure EMAIL_FROM_ADDRESS.',
      );
    }

    const sender = {
      email: senderEmail,
      name: payload.fromName ?? this.fromName,
    };

    const hasCustomHeaders =
      payload.headers && Object.keys(payload.headers).length > 0;

    try {
      const response = await this.httpClient.post<{ messageId?: string }>(
        'https://api.brevo.com/v3/smtp/email',
        {
          sender,
          to: [{ email: payload.to }],
          subject: payload.subject,
          htmlContent: payload.html,
          ...(hasCustomHeaders ? { headers: payload.headers } : {}),
        },
        {
          headers: {
            'api-key': effectiveApiKey,
            'Content-Type': 'application/json',
          },
          timeout: payload.timeoutMs ?? 10000,
        },
      );

      this.logger.log('Email sent successfully', {
        provider: 'brevo',
        step: 'complete',
      });

      return {
        messageId: response?.data?.messageId,
        httpStatus: response?.status,
        fromAddress: senderEmail,
      };
    } catch (error) {
      this.logger.error('Email send failed', {
        provider: 'brevo',
        step: 'send',
        err: serializeError(error),
      });
      throw buildEmailDeliveryError(error, senderEmail);
    }
  }
}
