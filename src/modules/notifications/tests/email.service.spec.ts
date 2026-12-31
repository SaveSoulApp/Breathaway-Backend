import * as fs from 'fs';

import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { DeepMockProxy, mockDeep, MockProxy } from 'jest-mock-extended';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import {
  EMAIL_ADAPTER_TOKEN,
  IEmailAdapter,
} from '@modules/notifications/email/adapters/email-adapter.interface';
import { EMAIL_TEMPLATE_MAP } from '@modules/notifications/email/email-template.registry';
import {
  EmailService,
  SendEmailOptions,
} from '@modules/notifications/email/email.service';
import { EmailType } from '@modules/notifications/enums/email-type.enum';
import { NotificationRecipientResolverService } from '@modules/notifications/recipient/notification-recipient-resolver.service';
import { UnsubscribeTokenService } from '@modules/preferences/unsubscribe-token.service';

// Mock fs to avoid actual file reads in unit tests
jest.mock('fs');
const mockFs = fs as jest.Mocked<typeof fs>;

describe('EmailService', () => {
  let service: EmailService;
  let mockRecipientResolver: {
    resolveEmails: jest.Mock;
    resolvePhoneNumbers: jest.Mock;
  };
  let mockAdapter: MockProxy<IEmailAdapter>;
  let mockLogger: MockProxy<LoggerService>;

  const STUB_TEMPLATE = '<p>Hello {{name}}</p>';
  const STUB_LAYOUT =
    '<!DOCTYPE html><html><body><img src="{{logoUrl}}" />{{{body}}}</body></html>';

  beforeEach(async () => {
    mockRecipientResolver = {
      resolveEmails: jest.fn(),
      resolvePhoneNumbers: jest.fn(),
    };
    mockAdapter = mockDeep<IEmailAdapter>();
    mockLogger = mockDeep<LoggerService>();
    const contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      event: jest.fn(),
      verbose: jest.fn(),
    };
    mockLogger.forContext.mockReturnValue(contextualLogger as never);

    // Stub fs.existsSync + fs.readdirSync + fs.readFileSync
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readdirSync.mockReturnValue(
      [] as unknown as ReturnType<typeof fs.readdirSync>,
    );
    mockFs.readFileSync.mockImplementation((filePath: unknown) => {
      const fp = String(filePath);
      if (fp.includes('layout.hbs')) return STUB_LAYOUT;
      return STUB_TEMPLATE;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        EmailService,
        { provide: LoggerService, useValue: mockLogger },
        {
          provide: NotificationRecipientResolverService,
          useValue: mockRecipientResolver,
        },
        { provide: EMAIL_ADAPTER_TOKEN, useValue: mockAdapter },
      ],
    }).compile();

    service = module.get<EmailService>(EmailService);
    service.onModuleInit();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('send', () => {
    it('should resolve and decrypt emails and call adapter for each recipient', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
          [
            'user-2',
            { userId: 'user-2', email: 'bob@example.com', firstName: 'Bob' },
          ],
        ]),
      );

      mockAdapter.send.mockResolvedValue(undefined);

      const options: SendEmailOptions = {
        emailType: EmailType.WELCOME,
        userIds: ['user-1', 'user-2'],
        templateData: {
          name: 'Alice',
          appUrl: 'https://app.breathaway.com',
          currentYear: 2026,
        },
      };

      await service.send(options);

      expect(mockRecipientResolver.resolveEmails).toHaveBeenCalledWith([
        'user-1',
        'user-2',
      ]);
      expect(mockAdapter.send).toHaveBeenCalledTimes(2);
    });

    it('should skip sending if no userIds are provided', async () => {
      await service.send({
        emailType: EmailType.WELCOME,
        userIds: [],
        templateData: {},
      });

      expect(mockRecipientResolver.resolveEmails).not.toHaveBeenCalled();
      expect(mockAdapter.send).not.toHaveBeenCalled();
    });

    it('should skip sending if no valid email addresses are resolved', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(new Map());

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1'],
        templateData: { name: 'Ghost' },
      });

      expect(mockRecipientResolver.resolveEmails).toHaveBeenCalledWith([
        'user-1',
      ]);
      expect(mockAdapter.send).not.toHaveBeenCalled();
    });

    it('should continue sending to remaining recipients if one user was not resolved', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-2',
            { userId: 'user-2', email: 'bob@example.com', firstName: 'Bob' },
          ],
        ]),
      );

      mockAdapter.send.mockResolvedValue(undefined);

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1', 'user-2'],
        templateData: { name: 'Test', appUrl: '', currentYear: 2026 },
      });

      expect(mockAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'bob@example.com' }),
      );
    });

    it('should deduplicate recipients if multiple credentials resolve to the same email', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
          [
            'user-2',
            {
              userId: 'user-2',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
        ]),
      );

      mockAdapter.send.mockResolvedValue(undefined);

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1', 'user-2'],
        templateData: { name: 'Alice', appUrl: '', currentYear: 2026 },
      });

      expect(mockAdapter.send).toHaveBeenCalledTimes(1);
      expect(mockAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'alice@example.com' }),
      );
    });

    it('should continue sending to remaining recipients if one adapter call fails', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
          [
            'user-2',
            { userId: 'user-2', email: 'bob@example.com', firstName: 'Bob' },
          ],
        ]),
      );

      mockAdapter.send
        .mockRejectedValueOnce(new Error('delivery failure'))
        .mockResolvedValueOnce(undefined);

      await expect(
        service.send({
          emailType: EmailType.WELCOME,
          userIds: ['user-1', 'user-2'],
          templateData: { name: 'Test', appUrl: '', currentYear: 2026 },
        }),
      ).resolves.not.toThrow();

      expect(mockAdapter.send).toHaveBeenCalledTimes(2);
    });

    it('should render the subject using Handlebars with templateData', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'test@example.com',
              firstName: 'Mohit',
            },
          ],
        ]),
      );
      mockAdapter.send.mockResolvedValue(undefined);

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1'],
        templateData: { name: 'Mohit', appUrl: '', currentYear: 2026 },
      });

      const callArgs = mockAdapter.send.mock.calls[0][0];
      expect(callArgs.subject).toContain('Mohit');
      expect(callArgs.to).toBe('test@example.com');
    });

    it('should personalize template data individually for each recipient in batch sends', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
          [
            'user-2',
            { userId: 'user-2', email: 'bob@example.com', firstName: 'Bob' },
          ],
        ]),
      );
      mockAdapter.send.mockResolvedValue(undefined);

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1', 'user-2'],
        // Base template data includes shared variables, but caller passed a single name
        templateData: { name: 'SharedName', appUrl: '', currentYear: 2026 },
      });

      expect(mockAdapter.send).toHaveBeenCalledTimes(2);

      const aliceCall = mockAdapter.send.mock.calls.find(
        (call: any[]) => call[0].to === 'alice@example.com',
      )?.[0];
      const bobCall = mockAdapter.send.mock.calls.find(
        (call: any[]) => call[0].to === 'bob@example.com',
      )?.[0];

      expect(aliceCall).toBeDefined();
      expect(bobCall).toBeDefined();

      // Each recipient should have their own name rendered from their DB profile
      expect(aliceCall?.subject).toContain('Alice');
      expect(aliceCall?.subject).not.toContain('SharedName');
      expect(aliceCall?.html).toContain('Alice');

      expect(bobCall?.subject).toContain('Bob');
      expect(bobCall?.subject).not.toContain('SharedName');
      expect(bobCall?.html).toContain('Bob');
    });

    it('should support per-recipient custom template overrides via recipientData', async () => {
      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
          [
            'user-2',
            { userId: 'user-2', email: 'bob@example.com', firstName: 'Bob' },
          ],
        ]),
      );
      mockAdapter.send.mockResolvedValue(undefined);

      await service.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1', 'user-2'],
        templateData: { appUrl: '', currentYear: 2026 },
        recipientData: {
          'user-1': { name: 'AliceCustom' },
          'user-2': { name: 'BobCustom' },
        },
      });

      expect(mockAdapter.send).toHaveBeenCalledTimes(2);

      const aliceCall = mockAdapter.send.mock.calls.find(
        (call: any[]) => call[0].to === 'alice@example.com',
      )?.[0];
      const bobCall = mockAdapter.send.mock.calls.find(
        (call: any[]) => call[0].to === 'bob@example.com',
      )?.[0];

      expect(aliceCall).toBeDefined();
      expect(bobCall).toBeDefined();

      expect(aliceCall?.html).toContain('AliceCustom');
      expect(bobCall?.html).toContain('BobCustom');
    });
  });

  describe('sendDirect', () => {
    it('should directly render template and dispatch to email adapter', async () => {
      mockAdapter.send.mockResolvedValue(undefined);

      await service.sendDirect({
        to: 'target@example.com',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: {
          name: 'Charlie',
          otp: '123456',
          expiresInMinutes: 10,
        },
      });

      expect(mockAdapter.send).toHaveBeenCalledTimes(1);
      const call = mockAdapter.send.mock.calls[0][0];
      expect(call.to).toBe('target@example.com');
      expect(call.subject).toBe('Your BreathAway verification code is here 🔒');
      expect(call.html).toContain('Charlie');
      expect(call.html).toContain(
        'https://jxnkxtuewseugvgmikes.supabase.co/storage/v1/object/public/public-assets/logo/breathaway-wordmark.png',
      );
    });

    it('should gracefully abort when recipient address is empty', async () => {
      await service.sendDirect({
        to: '',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: { otp: '123456' },
      });

      expect(mockAdapter.send).not.toHaveBeenCalled();
    });

    it('should propagate errors when email adapter fails', async () => {
      mockAdapter.send.mockRejectedValue(new Error('Brevo connection timeout'));

      await expect(
        service.sendDirect({
          to: 'target@example.com',
          emailType: EmailType.EMAIL_VERIFICATION_OTP,
          templateData: { otp: '123456' },
        }),
      ).rejects.toThrow('Brevo connection timeout');
    });

    it('should mask recipient email in structured log entry', async () => {
      mockAdapter.send.mockResolvedValue(undefined);

      await service.sendDirect({
        to: 'target@example.com',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: { otp: '123456' },
      });

      const contextualLogger = mockLogger.forContext.mock.results[0].value as {
        log: jest.Mock;
      };
      expect(contextualLogger.log).toHaveBeenCalledWith(
        'Direct email sending started',
        expect.objectContaining({
          recipientEmail: 't••••t@example.com',
        }),
      );
    });
  });

  describe('EMAIL_TEMPLATE_MAP', () => {
    it('should have a registry entry for every EmailType value', () => {
      const allEmailTypes = Object.values(EmailType);
      allEmailTypes.forEach((emailType) => {
        expect(EMAIL_TEMPLATE_MAP[emailType]).toBeDefined();
        expect(EMAIL_TEMPLATE_MAP[emailType].templateFile).toBeTruthy();
        expect(EMAIL_TEMPLATE_MAP[emailType].subject).toBeTruthy();
      });
    });

    it('should compile and render all template files on disk without syntax errors', () => {
      const realFs = jest.requireActual('fs');
      const realPath = jest.requireActual('path');
      const HandlebarsActual = jest.requireActual('handlebars');

      // Register helpers
      HandlebarsActual.registerHelper(
        'gt',
        (a: unknown, b: unknown) => Number(a) > Number(b),
      );
      HandlebarsActual.registerHelper(
        'gte',
        (a: unknown, b: unknown) => Number(a) >= Number(b),
      );
      HandlebarsActual.registerHelper(
        'lt',
        (a: unknown, b: unknown) => Number(a) < Number(b),
      );
      HandlebarsActual.registerHelper(
        'lte',
        (a: unknown, b: unknown) => Number(a) <= Number(b),
      );
      HandlebarsActual.registerHelper(
        'eq',
        (a: unknown, b: unknown) => a === b,
      );

      const templatesDir = realPath.resolve(__dirname, '../templates');
      const partialsDir = realPath.join(templatesDir, 'partials');
      if (realFs.existsSync(partialsDir)) {
        for (const file of realFs.readdirSync(partialsDir)) {
          if (file.endsWith('.hbs')) {
            const name = realPath.basename(file, '.hbs');
            HandlebarsActual.registerPartial(
              name,
              realFs.readFileSync(realPath.join(partialsDir, file), 'utf-8'),
            );
          }
        }
      }

      const layoutSource = realFs.readFileSync(
        realPath.join(templatesDir, 'layout.hbs'),
        'utf-8',
      );
      const layoutDelegate = HandlebarsActual.compile(layoutSource);

      const samplePayloads: Record<string, Record<string, unknown>> = {
        [EmailType.WELCOME]: { name: 'Alice', ctaUrl: 'https://example.com' },
        [EmailType.LIKE_SENT]: {
          name: 'Alice',
          targetMaskedValue: '+1 555 ••• ••89',
          targetLabel: 'Bob',
          intent: 'CRUSH',
          expiresAt: '2026-12-31',
          notifyRecipientAnonymously: true,
        },
        [EmailType.NEW_MATCH]: {
          name: 'Alice',
          matchName: 'Bob',
          matchAvatarUrl: 'https://example.com/avatar.jpg',
          chatUrl: 'https://example.com/chat',
        },
        [EmailType.NEW_MESSAGE]: { senderName: 'Bob', messagePreview: 'Hey!' },
        [EmailType.CREDIT_UPDATE]: {
          name: 'Alice',
          creditChange: 10,
          creditBalance: 20,
        },
        [EmailType.CREDITS_PURCHASED]: {
          name: 'Alice',
          creditsAdded: 50,
          creditBalance: 100,
          transactionId: 'tx-123',
          expiresAt: '2027-01-01',
        },
        [EmailType.SYSTEM_ALERT]: { alertTitle: 'Alert', alertBody: 'Notice' },
        [EmailType.BUNDLE_EXPIRY_WARNING]: {
          name: 'Alice',
          count: 5,
          expiryDate: '2026-10-01',
          daysRemaining: 7,
          isUrgent: false,
        },
        [EmailType.LIKES_EXPIRED]: {
          name: 'Alice',
          count: 3,
          expiryDate: '2026-09-01',
        },
        [EmailType.IDENTITY_ADDED]: {
          name: 'Alice',
          identityType: 'Email',
          maskedValue: 'a••••e@gmail.com',
          addedAt: '2026-09-23 12:00 UTC',
          isVerified: true,
        },
        [EmailType.IDENTITY_REMOVED]: {
          name: 'Alice',
          identityType: 'Email',
          maskedValue: 'a••••e@gmail.com',
          removedAt: '2026-09-23 12:00 UTC',
        },
        [EmailType.CREDITS_USED]: {
          name: 'Alice',
          creditsUsed: 1,
          creditBalance: 19,
          usedAt: '2026-09-23 12:00 UTC',
        },
        [EmailType.DEVICE_ADDED]: {
          name: 'Alice',
          platform: 'IOS',
          deviceId: 'iPhone15,2',
          appVersion: '1.2.0',
          addedAt: '2026-09-23 12:00 UTC',
        },
        [EmailType.LIKE_WITHDRAWN]: {
          name: 'Alice',
          targetMaskedValue: '+1 555 ••• ••89',
          targetLabel: 'Bob',
          withdrawnAt: '2026-09-23 12:00 UTC',
        },
      };

      for (const emailType of Object.values(EmailType)) {
        const config = EMAIL_TEMPLATE_MAP[emailType];
        const templatePath = realPath.join(
          templatesDir,
          `${config.templateFile}.hbs`,
        );
        expect(realFs.existsSync(templatePath)).toBe(true);

        const templateSource = realFs.readFileSync(templatePath, 'utf-8');
        expect(() => {
          const compiled = HandlebarsActual.compile(templateSource);
          const payload = samplePayloads[emailType] ?? { name: 'Test' };
          const content = compiled(payload);
          layoutDelegate({ ...payload, body: content });
        }).not.toThrow();

        // Verify fallback when recipient name is empty/missing
        expect(() => {
          const compiled = HandlebarsActual.compile(templateSource);
          const payloadWithoutName = {
            ...(samplePayloads[emailType] ?? {}),
            name: '',
          };
          const contentWithoutName = compiled(payloadWithoutName);
          layoutDelegate({ ...payloadWithoutName, body: contentWithoutName });

          // Ensure no dangling commas from missing names
          expect(contentWithoutName).not.toMatch(/Hi ,/);
          expect(contentWithoutName).not.toMatch(/aboard, !/);
          expect(contentWithoutName).not.toMatch(/purchase, !/);
          expect(contentWithoutName).not.toMatch(/updated, </);
          expect(contentWithoutName).not.toMatch(/sent, !/);
          expect(contentWithoutName).not.toMatch(/match, !/);
        }).not.toThrow();
      }
    });

    it('should render anonymous notification copy in like-sent template when notifyRecipientAnonymously is true', () => {
      const realFs = jest.requireActual('fs');
      const realPath = jest.requireActual('path');
      const HandlebarsActual = jest.requireActual('handlebars');
      const templatesDir = realPath.resolve(__dirname, '../templates');
      const templatePath = realPath.join(templatesDir, 'like-sent.hbs');
      const templateSource = realFs.readFileSync(templatePath, 'utf-8');
      const compiled = HandlebarsActual.compile(templateSource);

      const html = compiled({
        name: 'Alice',
        targetMaskedValue: '+1 555 ••• ••89',
        notifyRecipientAnonymously: true,
      });

      expect(html).toContain(
        "We'll anonymously let them know someone likes them",
      );
      expect(html).not.toContain('You chose to keep this silent');
    });

    it('should render silent notification copy in like-sent template when notifyRecipientAnonymously is false', () => {
      const realFs = jest.requireActual('fs');
      const realPath = jest.requireActual('path');
      const HandlebarsActual = jest.requireActual('handlebars');
      const templatesDir = realPath.resolve(__dirname, '../templates');
      const templatePath = realPath.join(templatesDir, 'like-sent.hbs');
      const templateSource = realFs.readFileSync(templatePath, 'utf-8');
      const compiled = HandlebarsActual.compile(templateSource);

      const html = compiled({
        name: 'Alice',
        targetMaskedValue: '+1 555 ••• ••89',
        notifyRecipientAnonymously: false,
      });

      expect(html).toContain('You chose to keep this silent');
      expect(html).not.toContain(
        "We'll anonymously let them know someone likes them",
      );
    });

    it('should render new-match template cleanly with and without recipient name and with liked identity', () => {
      const realFs = jest.requireActual('fs');
      const realPath = jest.requireActual('path');
      const HandlebarsActual = jest.requireActual('handlebars');
      const templatesDir = realPath.resolve(__dirname, '../templates');
      const templatePath = realPath.join(templatesDir, 'new-match.hbs');
      const templateSource = realFs.readFileSync(templatePath, 'utf-8');
      const compiled = HandlebarsActual.compile(templateSource);

      const subjectTemplate = HandlebarsActual.compile(
        EMAIL_TEMPLATE_MAP[EmailType.NEW_MATCH].subject,
      );

      // Case 1: Recipient has name, match is an Instagram handle
      const htmlWithName = compiled({
        name: 'Alice',
        matchName: '@rahul.dravid',
        chatUrl: '/matches/123',
      });
      const subjectWithName = subjectTemplate({ name: 'Alice' });

      expect(subjectWithName).toBe("It's a Match, Alice! 💫");
      expect(htmlWithName).toContain("You've got a match,\n    Alice! 💫");
      expect(htmlWithName).toContain(
        'The stars aligned — you and\n  <strong>@rahul.dravid</strong>\n  have both liked each other.',
      );
      expect(htmlWithName).not.toContain('someone');

      // Case 2: Recipient has NO name, match is a Phone number
      const htmlWithoutName = compiled({
        name: '',
        matchName: '+918765432345',
        chatUrl: '/matches/123',
      });
      const subjectWithoutName = subjectTemplate({ name: '' });

      expect(subjectWithoutName).toBe("It's a Match! 💫");
      expect(htmlWithoutName).toContain("You've got a match! 💫");
      expect(htmlWithoutName).not.toContain("You've got a match,");
      expect(htmlWithoutName).toContain(
        'The stars aligned — you and\n  <strong>+918765432345</strong>\n  have both liked each other.',
      );
      expect(htmlWithoutName).not.toContain('someone');

      // Case 3: Verify CTA resolves to absolute URL when appUrl is provided
      const htmlWithAppUrl = compiled({
        name: 'Alice',
        matchName: 'Bob',
        chatUrl: '/matches/01M8CBKDGQNASHVT2YB1MGDBK5',
        appUrl: 'https://dev.breathaway.app/app/',
      });
      expect(htmlWithAppUrl).toContain(
        "href='https://dev.breathaway.app/app/matches/01M8CBKDGQNASHVT2YB1MGDBK5'",
      );
    });
  });

  describe('Handlebars helpers & template compilation', () => {
    it('should compile and cache template on demand via getOrCompileTemplate', () => {
      // Arrange
      (service as any).templateCache.clear();
      mockFs.readFileSync.mockReturnValue('<p>Compiled on demand</p>');

      // Act
      const template1 = (service as any).getOrCompileTemplate(
        EmailType.WELCOME,
      );
      const template2 = (service as any).getOrCompileTemplate(
        EmailType.WELCOME,
      );

      // Assert
      expect(template1).toBe(template2); // cached instance
      expect(template1({ name: 'Alice' })).toBe('<p>Compiled on demand</p>');
    });

    it('should evaluate registered Handlebars helpers (gt, gte, lt, lte, eq)', () => {
      const Handlebars = require('handlebars');
      expect(Handlebars.helpers.gt(5, 3)).toBe(true);
      expect(Handlebars.helpers.gt(3, 5)).toBe(false);
      expect(Handlebars.helpers.gte(5, 5)).toBe(true);
      expect(Handlebars.helpers.gte(4, 5)).toBe(false);
      expect(Handlebars.helpers.lt(2, 4)).toBe(true);
      expect(Handlebars.helpers.lt(5, 4)).toBe(false);
      expect(Handlebars.helpers.lte(4, 4)).toBe(true);
      expect(Handlebars.helpers.lte(5, 4)).toBe(false);
      expect(Handlebars.helpers.eq('same', 'same')).toBe(true);
      expect(Handlebars.helpers.eq('a', 'b')).toBe(false);
      expect(Handlebars.helpers.eq(1, 1)).toBe(true);
      expect(Handlebars.helpers.eq('1', 1)).toBe(true);
      expect(Handlebars.helpers.eq(2, 1)).toBe(false);
      expect(Handlebars.helpers.eq('', 0)).toBe(false);
      expect(Handlebars.helpers.eq(null, 0)).toBe(false);
      expect(Handlebars.helpers.eq(false, 0)).toBe(false);
      expect(Handlebars.helpers.eq(0, 0)).toBe(true);
      expect(Handlebars.helpers.pluralize(1, 'credit', 'credits')).toBe(
        'credit',
      );
      expect(Handlebars.helpers.pluralize(2, 'credit', 'credits')).toBe(
        'credits',
      );
      expect(Handlebars.helpers.pluralize(0, 'credit', 'credits')).toBe(
        'credits',
      );
      expect(
        Handlebars.helpers.absoluteUrl(
          '/matches/123',
          'https://dev.breathaway.app/app/',
        ),
      ).toBe('https://dev.breathaway.app/app/matches/123');
      expect(
        Handlebars.helpers.absoluteUrl(
          'https://custom.com/chat',
          'https://dev.breathaway.app/app/',
        ),
      ).toBe('https://custom.com/chat');
      expect(Handlebars.helpers.absoluteUrl('/matches/123', '')).toBe(
        '/matches/123',
      );
    });

    it('should warn when partials directory does not exist and continue', () => {
      // Arrange
      mockFs.existsSync.mockImplementation((p) => {
        if (String(p).includes('partials')) return false;
        return true;
      });

      // Act & Assert — should not throw
      expect(() => (service as any).registerPartials()).not.toThrow();
    });

    it('should register partials when partial files exist', () => {
      // Arrange
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockReturnValue([
        'header.hbs',
      ] as unknown as ReturnType<typeof fs.readdirSync>);
      mockFs.readFileSync.mockReturnValue('<header>App</header>');

      // Act
      (service as any).registerPartials();

      // Assert
      const Handlebars = require('handlebars');
      expect(Handlebars.partials['header']).toBeDefined();
    });
  });

  describe('sendDirectWithDiagnostics', () => {
    it('returns success diagnostics when adapter succeeds', async () => {
      mockAdapter.send.mockResolvedValue(undefined);

      const result = await service.sendDirectWithDiagnostics({
        to: 'target@example.com',
        emailType: EmailType.WELCOME,
        templateData: { name: 'Charlie' },
        provider: 'resend',
        apiKeyOverrides: { resend: 're_live_override' },
      });

      expect(result).toEqual({
        success: true,
        providerUsed: 'resend',
        attempts: [{ provider: 'resend', success: true }],
      });
      expect(mockAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'target@example.com',
          apiKeyOverride: 're_live_override',
        }),
      );
    });

    it('returns failure diagnostics instead of throwing when adapter rejects', async () => {
      mockAdapter.send.mockRejectedValue(new Error('Resend 401'));

      const result = await service.sendDirectWithDiagnostics({
        to: 'target@example.com',
        emailType: EmailType.WELCOME,
        templateData: {},
        provider: 'resend',
      });

      expect(result).toEqual({
        success: false,
        attempts: [{ provider: 'resend', success: false, error: 'Resend 401' }],
        errorMessage: 'Resend 401',
      });
    });

    it('sets providerUsed to fallbackProvider when provider option is omitted on non-failover adapter', async () => {
      mockAdapter.send.mockResolvedValue({
        httpStatus: 200,
        messageId: 'msg-fallback-1',
      });

      const result = await service.sendDirectWithDiagnostics({
        to: 'target@example.com',
        emailType: EmailType.WELCOME,
        templateData: { name: 'Charlie' },
      });

      expect(result).toEqual({
        success: true,
        providerUsed: 'resend',
        httpStatus: 200,
        messageId: 'msg-fallback-1',
        attempts: [
          {
            provider: 'resend',
            success: true,
            httpStatus: 200,
            messageId: 'msg-fallback-1',
          },
        ],
      });
    });

    it('resolves bundled template directory paths when ../templates does not exist', async () => {
      mockFs.existsSync.mockImplementation((targetPath) => {
        return String(targetPath).endsWith('modules/notifications/templates');
      });

      const moduleRef = await Test.createTestingModule({
        providers: [
          EmailService,
          { provide: LoggerService, useValue: mockLogger },
          {
            provide: NotificationRecipientResolverService,
            useValue: mockRecipientResolver,
          },
          { provide: EMAIL_ADAPTER_TOKEN, useValue: mockAdapter },
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        ],
      }).compile();

      const freshService = moduleRef.get<EmailService>(EmailService);
      expect(
        (freshService as unknown as { templatesDir: string }).templatesDir,
      ).toContain('modules/notifications/templates');
    });
  });

  describe('RFC 8058 unsubscribe headers & footer injection', () => {
    it('generates per-recipient unsubscribeToken, unsubscribeUrl, and List-Unsubscribe headers on send()', async () => {
      const mockTokenService = {
        generateToken: jest.fn((userId: string) => `tok.${userId}`),
      };
      const mockConfig = {
        get: jest.fn((key: string) => {
          if (key === 'API_URL') return 'https://api.breathaway.app/';
          if (key === 'APP_URL') return 'https://breathaway.app/app';
          return undefined;
        }),
      };

      mockFs.readFileSync.mockImplementation((filePath: unknown) => {
        const fp = String(filePath);
        if (fp.includes('layout.hbs')) {
          return '<!DOCTYPE html><html><body>{{{body}}}<a href="{{{unsubscribeUrl}}}">Unsubscribe</a></body></html>';
        }
        return '<p>Hello {{name}}</p>';
      });

      const moduleRef = await Test.createTestingModule({
        providers: [
          EmailService,
          { provide: LoggerService, useValue: mockLogger },
          {
            provide: NotificationRecipientResolverService,
            useValue: mockRecipientResolver,
          },
          { provide: EMAIL_ADAPTER_TOKEN, useValue: mockAdapter },
          { provide: ConfigService, useValue: mockConfig },
          { provide: UnsubscribeTokenService, useValue: mockTokenService },
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        ],
      }).compile();

      const emailSvc = moduleRef.get<EmailService>(EmailService);
      emailSvc.onModuleInit();

      mockRecipientResolver.resolveEmails.mockResolvedValue(
        new Map([
          [
            'user-1',
            {
              userId: 'user-1',
              email: 'alice@example.com',
              firstName: 'Alice',
            },
          ],
        ]),
      );
      mockAdapter.send.mockResolvedValue(undefined);

      await emailSvc.send({
        emailType: EmailType.WELCOME,
        userIds: ['user-1'],
        templateData: {},
      });

      const expectedUrl =
        'https://api.breathaway.app/api/v1/preferences/unsubscribe?token=tok.user-1';
      expect(mockTokenService.generateToken).toHaveBeenCalledWith('user-1');
      expect(mockAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'alice@example.com',
          html: expect.stringContaining(expectedUrl),
          headers: {
            'List-Unsubscribe': `<${expectedUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        }),
      );
    });

    it('does not attach List-Unsubscribe headers on sendDirect()', async () => {
      const mockTokenService = {
        generateToken: jest.fn(),
      };

      const moduleRef = await Test.createTestingModule({
        providers: [
          EmailService,
          { provide: LoggerService, useValue: mockLogger },
          {
            provide: NotificationRecipientResolverService,
            useValue: mockRecipientResolver,
          },
          { provide: EMAIL_ADAPTER_TOKEN, useValue: mockAdapter },
          { provide: UnsubscribeTokenService, useValue: mockTokenService },
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        ],
      }).compile();

      const emailSvc = moduleRef.get<EmailService>(EmailService);
      emailSvc.onModuleInit();
      mockAdapter.send.mockResolvedValue(undefined);

      await emailSvc.sendDirect({
        to: 'verify@example.com',
        emailType: EmailType.EMAIL_VERIFICATION_OTP,
        templateData: { otp: '123456', expiresInMinutes: 10 },
      });

      expect(mockTokenService.generateToken).not.toHaveBeenCalled();
      const sentPayload = mockAdapter.send.mock.calls[0][0];
      expect(sentPayload.headers).toBeUndefined();
    });
  });
});
