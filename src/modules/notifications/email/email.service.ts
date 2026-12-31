import * as fs from 'fs';
import * as path from 'path';

import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Handlebars from 'handlebars';

import { maskEmail } from '@common/utils/email.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { UnsubscribeTokenService } from '@modules/preferences/unsubscribe-token.service';

import { registerNotificationHandlebarsHelpers } from '../handlebars.helpers';
import { NotificationRecipientResolverService } from '../recipient/notification-recipient-resolver.service';
import {
  EMAIL_ADAPTER_TOKEN,
  EmailPayload,
  EmailProviderName,
  EmailSendResult,
  type IEmailAdapter,
} from './adapters/email-adapter.interface';
import { extractEmailErrorMetadata } from './adapters/email-error.util';
import {
  EmailDeliveryDiagnostics,
  EmailProviderAttempt,
  FailoverEmailAdapter,
} from './adapters/failover.email.adapter';
import { EMAIL_TEMPLATE_MAP } from './email-template.registry';

export interface SendEmailOptions {
  /** The type of email — drives template and subject selection */
  emailType: EmailType;
  /** User IDs whose email addresses will be resolved from the database */
  userIds: string[];
  /**
   * Handlebars data for both subject and body rendering.
   * Common keys: name, etc. Template-specific keys documented on each template.
   */
  templateData: Record<string, unknown>;
  /**
   * Optional map of userId -> custom template data overrides for per-recipient personalization
   * in batch dispatches.
   */
  recipientData?: Record<string, Record<string, unknown>>;
}

export interface SendDirectEmailOptions {
  /** Recipient email address */
  to: string;
  /** The type of email — drives template and subject selection */
  emailType: EmailType;
  /**
   * Handlebars data for both subject and body rendering.
   */
  templateData: Record<string, unknown>;
}

export interface SendDirectEmailDiagnosticsOptions extends SendDirectEmailOptions {
  /** Optional single provider to test instead of the failover chain */
  provider?: EmailProviderName;
  /** Optional runtime API key overrides resolved from GCP Secret Manager */
  apiKeyOverrides?: Partial<Record<EmailProviderName, string>>;
  /** Optional per-provider HTTP timeout override in milliseconds */
  timeoutMs?: number;
}

export type SendDirectEmailDiagnosticsResult = EmailDeliveryDiagnostics;

/**
 * Compiles and caches Handlebars layouts, partials, and per-`EmailType` templates at startup,
 * resolves verified recipient addresses, and dispatches transactional emails through the bound
 * `IEmailAdapter` (`FailoverEmailAdapter`).
 */
@Injectable()
export class EmailService extends BaseService implements OnModuleInit {
  /** Compiled layout template — cached at startup */
  private layoutTemplate!: Handlebars.TemplateDelegate;

  /** Cache of compiled content templates keyed by EmailType */
  private readonly templateCache = new Map<
    EmailType,
    Handlebars.TemplateDelegate
  >();

  private readonly templatesDir: string;

  constructor(
    loggerService: LoggerService,
    private readonly recipientResolver: NotificationRecipientResolverService,
    @Inject(EMAIL_ADAPTER_TOKEN)
    private readonly emailAdapter: IEmailAdapter,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly unsubscribeTokenService?: UnsubscribeTokenService,
  ) {
    super(loggerService);
    this.templatesDir = this.resolveTemplatesDir();
  }

  /**
   * Resolves the templates directory across unbundled (`src`/`dist`), root bundle
   * (`dist/bundle/main.mjs`), and code-split chunk (`dist/bundle/chunks/*.mjs`) layouts.
   */
  private resolveTemplatesDir(): string {
    const candidates = [
      path.resolve(__dirname, '../templates'),
      path.resolve(__dirname, '../modules/notifications/templates'),
      path.resolve(__dirname, '../../modules/notifications/templates'),
      path.resolve(process.cwd(), 'dist/modules/notifications/templates'),
    ];
    return (
      candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]
    );
  }

  /**
   * Registers Handlebars partials and pre-compiles the layout at module init
   * to catch any template errors at startup rather than at send time.
   */
  onModuleInit(): void {
    this.registerHelpers();
    this.registerPartials();
    this.compileLayout();
    this.logger.log('EmailService template system initialized', {
      step: 'init',
    });
  }

  /**
   * Resolves user emails, renders the template with per-recipient name isolation in batch
   * sends, and dispatches via the active adapter.
   *
   * @param options - Email type, target user IDs, shared template data, and optional per-user overrides.
   */
  async send(options: SendEmailOptions): Promise<void> {
    const { emailType, userIds, templateData } = options;

    const ctx = {
      emailType,
      userIdsCount: userIds?.length ?? 0,
    };

    this.logger.log('Email sending started', { ...ctx, step: 'init' });

    if (!userIds || userIds.length === 0) {
      this.logger.warn('No userIds provided for email', {
        ...ctx,
        step: 'send_check',
      });
      return;
    }

    const templateConfig = EMAIL_TEMPLATE_MAP[emailType];
    if (!templateConfig) {
      this.logger.error('No template registered for email type', {
        ...ctx,
        step: 'template_lookup',
      });
      return;
    }

    // Resolve email addresses and recipient profiles via NotificationRecipientResolverService
    const contactsByUserId =
      await this.recipientResolver.resolveEmails(userIds);

    // Deduplicate by recipient email to avoid sending multiple messages to the same address
    const recipientByEmail = new Map<
      string,
      { userId: string; firstName?: string }
    >();

    for (const contact of contactsByUserId.values()) {
      if (!recipientByEmail.has(contact.email)) {
        recipientByEmail.set(contact.email, {
          userId: contact.userId,
          firstName: contact.firstName,
        });
      }
    }

    if (recipientByEmail.size === 0) {
      this.logger.warn('No valid email addresses resolved for userIds', {
        ...ctx,
        step: 'resolve_credentials',
      });
      return;
    }

    this.logger.debug('Dispatching emails to recipients', {
      ...ctx,
      step: 'send_emails',
      recipientCount: recipientByEmail.size,
    });

    const contentTemplate = this.getOrCompileTemplate(emailType);
    const isBatch = userIds.length > 1;

    const results = await Promise.allSettled(
      Array.from(recipientByEmail.entries()).map(([to, recipient]) => {
        const recipientTemplateData: Record<string, unknown> = {
          ...templateData,
        };

        // Merge per-recipient data override if provided for this user
        if (options.recipientData?.[recipient.userId]) {
          Object.assign(
            recipientTemplateData,
            options.recipientData[recipient.userId],
          );
        }

        // Isolate recipient name personalization:
        // - When sending to multiple users (batch), each recipient's name is resolved from their
        //   own DB profile (or recipientData override), avoiding leaking one user's name to all.
        // - When sending to a single user, use the caller-provided templateData.name if present,
        //   falling back to DB profile firstName.
        if (isBatch) {
          recipientTemplateData.name =
            (options.recipientData?.[recipient.userId]?.name as string) ??
            recipient.firstName ??
            '';
        } else if (!recipientTemplateData.name && recipient.firstName) {
          recipientTemplateData.name = recipient.firstName;
        }

        const unsubscribeMetadata = this.buildUnsubscribeMetadata(
          recipient.userId,
        );
        if (unsubscribeMetadata) {
          recipientTemplateData.unsubscribeToken = unsubscribeMetadata.token;
          recipientTemplateData.unsubscribeUrl = unsubscribeMetadata.url;
        }

        return this.renderAndSend(
          to,
          templateConfig.subject,
          contentTemplate,
          recipientTemplateData,
          unsubscribeMetadata?.headers,
        );
      }),
    );

    results.forEach((result: PromiseSettledResult<void>, index: number) => {
      if (result.status === 'rejected') {
        this.logger.error('Failed to send email to recipient', {
          ...ctx,
          step: 'send_emails',
          recipientIndex: index,
          err: serializeError(result.reason),
        });
      }
    });

    this.logger.event(LOG_EVENT.EMAIL_SENT, {
      ...ctx,
    });
  }

  /**
   * Directly dispatches an email to an explicit email address, bypassing database recipient lookup.
   *
   * Used for transactional flows like email verification where the recipient address is not yet
   * linked or persisted in the database.
   *
   * @param options - Direct email dispatch parameters (to, emailType, templateData).
   */
  async sendDirect(options: SendDirectEmailOptions): Promise<void> {
    const { to, emailType, templateData } = options;
    const ctx = { emailType, recipientEmail: maskEmail(to) };

    this.logger.log('Direct email sending started', { ...ctx, step: 'init' });

    if (!to) {
      this.logger.warn('Direct email aborted: recipient address is empty', {
        ...ctx,
        step: 'validate',
      });
      return;
    }

    const templateConfig = EMAIL_TEMPLATE_MAP[emailType];
    if (!templateConfig) {
      this.logger.error('No template registered for email type', {
        ...ctx,
        step: 'template_lookup',
      });
      return;
    }

    const contentTemplate = this.getOrCompileTemplate(emailType);

    try {
      await this.renderAndSend(
        to,
        templateConfig.subject,
        contentTemplate,
        templateData,
      );
      this.logger.event(LOG_EVENT.EMAIL_SENT, { ...ctx });
    } catch (error) {
      this.logger.error('Direct email dispatch failed', {
        ...ctx,
        step: 'send_direct',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Renders and sends an email directly to an explicit address while returning
   * per-provider diagnostic telemetry instead of throwing on transport failures.
   *
   * Used by admin status verification endpoints.
   */
  async sendDirectWithDiagnostics(
    options: SendDirectEmailDiagnosticsOptions,
  ): Promise<SendDirectEmailDiagnosticsResult> {
    const {
      to,
      emailType,
      templateData,
      provider,
      apiKeyOverrides,
      timeoutMs,
    } = options;
    const ctx = {
      emailType,
      recipientEmail: maskEmail(to),
      provider: provider ?? 'failover',
    };

    this.logger.log('Diagnostic direct email sending started', {
      ...ctx,
      step: 'init',
    });

    const templateConfig = EMAIL_TEMPLATE_MAP[emailType];
    if (!templateConfig) {
      return {
        success: false,
        attempts: [],
        errorMessage: `No template registered for email type: ${emailType}`,
      };
    }

    const contentTemplate = this.getOrCompileTemplate(emailType);
    const payload = this.buildRenderedEmailPayload(
      to,
      templateConfig.subject,
      contentTemplate,
      templateData,
    );

    if (this.emailAdapter instanceof FailoverEmailAdapter) {
      const diagnostics = await this.emailAdapter.sendWithDiagnostics(payload, {
        provider,
        apiKeyOverrides,
        timeoutMs,
      });

      this.logger.log('Diagnostic direct email sending completed', {
        ...ctx,
        success: diagnostics.success,
        providerUsed: diagnostics.providerUsed,
        attemptCount: diagnostics.attempts.length,
        step: 'complete',
      });

      return diagnostics;
    }

    const fallbackProvider = provider ?? 'resend';
    try {
      const fallbackKeyOverride = provider
        ? apiKeyOverrides?.[provider]
        : undefined;
      const result: EmailSendResult | void = await this.emailAdapter.send({
        ...payload,
        ...(fallbackKeyOverride ? { apiKeyOverride: fallbackKeyOverride } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const attempt: EmailProviderAttempt = {
        provider: fallbackProvider,
        success: true,
        ...(result?.fromAddress !== undefined
          ? { fromAddress: result.fromAddress }
          : {}),
        ...(result?.httpStatus !== undefined
          ? { httpStatus: result.httpStatus }
          : {}),
        ...(result?.messageId !== undefined
          ? { messageId: result.messageId }
          : {}),
      };
      return {
        success: true,
        providerUsed: fallbackProvider,
        ...(attempt.fromAddress !== undefined
          ? { fromAddress: attempt.fromAddress }
          : {}),
        ...(attempt.httpStatus !== undefined
          ? { httpStatus: attempt.httpStatus }
          : {}),
        ...(attempt.messageId !== undefined
          ? { messageId: attempt.messageId }
          : {}),
        attempts: [attempt],
      };
    } catch (error) {
      const metadata = extractEmailErrorMetadata(error);
      const attempt: EmailProviderAttempt = {
        provider: fallbackProvider,
        success: false,
        error: metadata.message,
        ...(metadata.fromAddress !== undefined
          ? { fromAddress: metadata.fromAddress }
          : {}),
        ...(metadata.httpStatus !== undefined
          ? { httpStatus: metadata.httpStatus }
          : {}),
      };
      return {
        success: false,
        ...(attempt.fromAddress !== undefined
          ? { fromAddress: attempt.fromAddress }
          : {}),
        ...(attempt.httpStatus !== undefined
          ? { httpStatus: attempt.httpStatus }
          : {}),
        attempts: [attempt],
        errorMessage: metadata.message,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async renderAndSend(
    to: string,
    subjectTemplate: string,
    contentTemplate: Handlebars.TemplateDelegate,
    data: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<void> {
    const payload = this.buildRenderedEmailPayload(
      to,
      subjectTemplate,
      contentTemplate,
      data,
      headers,
    );
    await this.emailAdapter.send(payload);
  }

  private buildUnsubscribeMetadata(userId: string): {
    token: string;
    url: string;
    headers: Record<string, string>;
  } | null {
    if (!this.unsubscribeTokenService) {
      return null;
    }

    try {
      const token = this.unsubscribeTokenService.generateToken(userId);
      const rawApiUrl =
        this.configService?.get<string>('API_URL') ||
        'https://backend-service-iluznymhka-el.a.run.app';
      const apiUrl = rawApiUrl.replace(/\/+$/, '');
      const url = `${apiUrl}/api/v1/preferences/unsubscribe?token=${encodeURIComponent(token)}`;

      return {
        token,
        url,
        headers: {
          'List-Unsubscribe': `<${url}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
    } catch (error) {
      this.logger.warn(
        'Skipping unsubscribe headers: unable to generate unsubscribe token',
        {
          userId,
          step: 'build_unsubscribe_metadata',
          err: serializeError(error),
        },
      );
      return null;
    }
  }

  private buildRenderedEmailPayload(
    to: string,
    subjectTemplate: string,
    contentTemplate: Handlebars.TemplateDelegate,
    data: Record<string, unknown>,
    headers?: Record<string, string>,
  ): EmailPayload {
    const rawAppUrl =
      this.configService?.get<string>('APP_URL') ||
      'https://breathaway.app/app';
    const appUrl = rawAppUrl.replace(/\/+$/, '');
    const defaultData: Record<string, unknown> = {
      appUrl,
      logoUrl:
        this.configService?.get<string>('EMAIL_LOGO_URL') ||
        'https://jxnkxtuewseugvgmikes.supabase.co/storage/v1/object/public/public-assets/logo/breathaway-wordmark.png',
      currentYear: new Date().getFullYear(),
    };
    const mergedData: Record<string, unknown> = { ...defaultData, ...data };

    // Normalize relative URLs to absolute URLs for email clients
    if (
      typeof mergedData.chatUrl === 'string' &&
      mergedData.chatUrl.startsWith('/')
    ) {
      mergedData.chatUrl = `${appUrl}${mergedData.chatUrl}`;
    } else if (
      !mergedData.chatUrl &&
      typeof mergedData.matchId === 'string' &&
      mergedData.matchId
    ) {
      mergedData.chatUrl = `${appUrl}/matches/${mergedData.matchId}`;
    }
    if (
      typeof mergedData.ctaUrl === 'string' &&
      mergedData.ctaUrl.startsWith('/')
    ) {
      mergedData.ctaUrl = `${appUrl}${mergedData.ctaUrl}`;
    } else if (
      !mergedData.ctaUrl &&
      typeof mergedData.link === 'string' &&
      mergedData.link.startsWith('/')
    ) {
      mergedData.ctaUrl = `${appUrl}${mergedData.link}`;
    }

    const subject = Handlebars.compile(subjectTemplate)(mergedData);
    const contentHtml = contentTemplate(mergedData);
    const html = this.layoutTemplate({ ...mergedData, body: contentHtml });

    return {
      to,
      subject,
      html,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  private getOrCompileTemplate(
    emailType: EmailType,
  ): Handlebars.TemplateDelegate {
    if (this.templateCache.has(emailType)) {
      return this.templateCache.get(emailType)!;
    }

    const { templateFile } = EMAIL_TEMPLATE_MAP[emailType];
    const filePath = path.join(this.templatesDir, `${templateFile}.hbs`);
    const source = fs.readFileSync(filePath, 'utf-8');
    const compiled = Handlebars.compile(source);
    this.templateCache.set(emailType, compiled);
    return compiled;
  }

  private compileLayout(): void {
    const layoutPath = path.join(this.templatesDir, 'layout.hbs');
    const source = fs.readFileSync(layoutPath, 'utf-8');
    this.layoutTemplate = Handlebars.compile(source);
  }

  private registerHelpers(): void {
    registerNotificationHandlebarsHelpers();
  }

  private registerPartials(): void {
    const partialsDir = path.join(this.templatesDir, 'partials');
    if (!fs.existsSync(partialsDir)) {
      this.logger.warn('Partials directory not found', {
        partialsDir,
        step: 'register_partials',
      });
      return;
    }

    const partialFiles = fs
      .readdirSync(partialsDir)
      .filter((f) => f.endsWith('.hbs'));

    partialFiles.forEach((file) => {
      const name = path.basename(file, '.hbs');
      const source = fs.readFileSync(path.join(partialsDir, file), 'utf-8');
      Handlebars.registerPartial(name, source);
    });

    this.logger.debug('Registered Handlebars partials', {
      partialCount: partialFiles.length,
      step: 'register_partials',
    });
  }
}
