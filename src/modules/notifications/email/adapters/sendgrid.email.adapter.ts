import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { maskEmail } from '@common/utils/email.utils';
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

const SENDGRID_MAIL_SEND_URL = 'https://api.sendgrid.com/v3/mail/send';

/**
 * SendGrid HTTP REST email adapter (`POST /v3/mail/send`) routed through `HttpClientService`
 * for per-request API key isolation, bounded timeouts, and Cloud Trace header propagation.
 */
@Injectable()
export class SendGridEmailAdapter extends BaseService implements IEmailAdapter {
  private readonly apiKey: string;
  private readonly fromAddress: string;
  private readonly fromName: string;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
  ) {
    super(loggerService);

    this.apiKey = this.configService.get<string>('SENDGRID_API_KEY') ?? '';
    if (!this.apiKey) {
      this.logger.warn(
        'SENDGRID_API_KEY is not configured — SendGrid adapter will fail at send time',
        { step: 'init_config_warning' },
      );
    }

    this.fromAddress =
      this.configService.get<string>('EMAIL_FROM_ADDRESS') ?? '';
    if (!this.fromAddress) {
      this.logger.warn(
        'EMAIL_FROM_ADDRESS is not configured — SendGrid adapter will fail at send time',
        { step: 'init_config_warning' },
      );
    }

    this.fromName =
      this.configService.get<string>('EMAIL_FROM_NAME') ?? 'BreathAway';
  }

  /**
   * Sends a rendered HTML email through SendGrid's v3 Mail Send REST API.
   *
   * @param payload - Normalized recipient, sender override, subject, and HTML body.
   */
  async send(payload: EmailPayload): Promise<EmailSendResult> {
    const effectiveApiKey = payload.apiKeyOverride?.trim() || this.apiKey;
    if (!effectiveApiKey) {
      throw new Error(
        '[SendGrid] Cannot send email: SENDGRID_API_KEY is not configured',
      );
    }

    if (!payload.to) {
      throw new Error(
        '[SendGrid] Cannot send email: recipient address is missing',
      );
    }

    const senderEmail = payload.from ?? this.fromAddress;
    if (!senderEmail) {
      throw new Error(
        '[SendGrid] Cannot send email: sender address is missing. Configure EMAIL_FROM_ADDRESS.',
      );
    }

    const senderName = payload.fromName ?? this.fromName;

    const hasCustomHeaders =
      payload.headers && Object.keys(payload.headers).length > 0;

    try {
      const response = await this.httpClient.post<unknown>(
        SENDGRID_MAIL_SEND_URL,
        {
          personalizations: [{ to: [{ email: payload.to }] }],
          from: senderName
            ? { email: senderEmail, name: senderName }
            : { email: senderEmail },
          subject: payload.subject,
          content: [{ type: 'text/html', value: payload.html }],
          ...(hasCustomHeaders ? { headers: payload.headers } : {}),
        },
        {
          headers: {
            Authorization: `Bearer ${effectiveApiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: payload.timeoutMs ?? 10000,
        },
      );

      this.logger.log('Email sent successfully', {
        provider: 'sendgrid',
        recipient: maskEmail(payload.to),
        step: 'complete',
      });

      const headers = response?.headers as Record<string, unknown> | undefined;
      const rawMessageId = headers?.['x-message-id'];
      return {
        messageId: typeof rawMessageId === 'string' ? rawMessageId : undefined,
        httpStatus: response?.status,
        fromAddress: senderEmail,
      };
    } catch (error) {
      this.logger.error('Email send failed', {
        provider: 'sendgrid',
        recipient: maskEmail(payload.to),
        step: 'send',
        err: serializeError(error),
      });
      throw buildEmailDeliveryError(error, senderEmail);
    }
  }
}
