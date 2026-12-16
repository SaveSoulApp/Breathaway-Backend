import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import SendGrid from '@sendgrid/mail';
import {
  EmailPayload,
  EmailSendResult,
  IEmailAdapter,
} from './email-adapter.interface';

/**
 * SendGrid `@sendgrid/mail` SDK adapter used inside the cascading email failover chain.
 */
@Injectable()
export class SendGridEmailAdapter extends BaseService implements IEmailAdapter {
  private readonly apiKey: string;
  private readonly fromAddress: string;
  private readonly fromName: string;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
  ) {
    super(loggerService);

    this.apiKey = this.configService.get<string>('SENDGRID_API_KEY') ?? '';
    if (!this.apiKey) {
      this.logger.warn(
        'SENDGRID_API_KEY is not configured — SendGrid adapter will fail at send time',
      );
    } else {
      SendGrid.setApiKey(this.apiKey);
    }

    this.fromAddress =
      this.configService.get<string>('EMAIL_FROM_ADDRESS') ?? '';
    this.fromName =
      this.configService.get<string>('EMAIL_FROM_NAME') ?? 'BreathAway';
  }

  /**
   * Sends a rendered HTML email through the configured SendGrid API client.
   *
   * @param payload - Normalized recipient, sender override, subject, and HTML body.
   */
  async send(payload: EmailPayload): Promise<EmailSendResult> {
    const overrideKey = payload.apiKeyOverride?.trim();
    const effectiveApiKey = overrideKey || this.apiKey;
    if (!effectiveApiKey) {
      throw new Error(
        '[SendGrid] Cannot send email: SENDGRID_API_KEY is not configured',
      );
    }

    const senderEmail = payload.from ?? this.fromAddress;
    const from = {
      email: senderEmail,
      name: payload.fromName ?? this.fromName,
    };

    if (overrideKey) {
      SendGrid.setApiKey(overrideKey);
    }

    try {
      const sendPromise = SendGrid.send({
        to: payload.to,
        from,
        subject: payload.subject,
        html: payload.html,
      });

      const [response] = await this.awaitWithTimeout(
        sendPromise,
        payload.timeoutMs,
      );

      this.logger.log(`[SendGrid] Email sent successfully to: ${payload.to}`);

      const headers = response?.headers as Record<string, unknown> | undefined;
      const rawMessageId = headers?.['x-message-id'];
      return {
        messageId: typeof rawMessageId === 'string' ? rawMessageId : undefined,
        httpStatus: response?.statusCode,
        fromAddress: senderEmail,
      };
    } catch (error) {
      this.logger.error(`[SendGrid] Failed to send email to ${payload.to}:`, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      if (overrideKey && this.apiKey) {
        SendGrid.setApiKey(this.apiKey);
      }
    }
  }

  private async awaitWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return promise;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `[SendGrid] Email delivery timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
