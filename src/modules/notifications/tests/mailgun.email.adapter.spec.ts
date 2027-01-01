import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { mockDeep, MockProxy } from 'jest-mock-extended';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';
import { MailgunEmailAdapter } from '@modules/notifications/email/adapters/mailgun.email.adapter';

describe('MailgunEmailAdapter', () => {
  let adapter: MailgunEmailAdapter;
  let mockLogger: MockProxy<LoggerService>;
  let mockConfigService: MockProxy<ConfigService>;
  let contextualLogger: Record<string, jest.Mock>;
  const mockHttpClient = {
    post: jest.fn(),
  };

  beforeEach(async () => {
    mockLogger = mockDeep<LoggerService>();
    mockConfigService = mockDeep<ConfigService>();

    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      event: jest.fn(),
    };
    mockLogger.forContext.mockReturnValue(contextualLogger as never);

    mockConfigService.get.mockImplementation((key: string) => {
      switch (key) {
        case 'MAILGUN_API_KEY':
          return 'test-mailgun-api-key';
        case 'MAILGUN_DOMAIN':
          return 'mg.breathaway.com';
        case 'MAILGUN_HOST':
          return 'api.mailgun.net';
        case 'EMAIL_FROM_ADDRESS':
          return 'no-reply@breathaway.com';
        case 'EMAIL_FROM_NAME':
          return 'BreathAway';
        default:
          return undefined;
      }
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        MailgunEmailAdapter,
        { provide: LoggerService, useValue: mockLogger },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: HttpClientService, useValue: mockHttpClient },
      ],
    }).compile();

    adapter = module.get<MailgunEmailAdapter>(MailgunEmailAdapter);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor warnings', () => {
    it('should warn when MAILGUN_API_KEY, MAILGUN_DOMAIN, or EMAIL_FROM_ADDRESS is missing', async () => {
      mockConfigService.get.mockReturnValue(undefined);

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          MailgunEmailAdapter,
          { provide: LoggerService, useValue: mockLogger },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: HttpClientService, useValue: mockHttpClient },
        ],
      }).compile();

      module.get<MailgunEmailAdapter>(MailgunEmailAdapter);

      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'MAILGUN_API_KEY is not configured — Mailgun adapter will fail at send time',
      );
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'MAILGUN_DOMAIN is not configured — Mailgun adapter will fail at send time',
      );
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'EMAIL_FROM_ADDRESS is not configured — Mailgun adapter will fall back to an empty sender',
      );
    });
  });

  describe('send', () => {
    it('should send email using axios with form data and basic auth', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: { id: '<mailgun-id>' },
      });

      await adapter.send({
        to: 'user@example.com',
        subject: 'Welcome',
        html: '<p>Welcome!</p>',
      });

      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://api.mailgun.net/v3/mg.breathaway.com/messages',
        expect.anything(),
        expect.objectContaining({
          auth: {
            username: 'api',
            password: 'test-mailgun-api-key',
          },
        }),
      );
      expect(contextualLogger.log).toHaveBeenCalledWith(
        'Email sent successfully',
        expect.objectContaining({ provider: 'mailgun', step: 'complete' }),
      );
    });

    it('should throw when recipient to is missing', async () => {
      await expect(
        adapter.send({
          to: '',
          subject: 'Test',
          html: '<p>Test</p>',
        }),
      ).rejects.toThrow(
        '[Mailgun] Cannot send email: recipient address is missing',
      );

      expect(mockHttpClient.post).not.toHaveBeenCalled();
    });

    it('should throw when sender address is missing', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'MAILGUN_API_KEY') return 'test-mailgun-api-key';
        if (key === 'MAILGUN_DOMAIN') return 'mg.breathaway.com';
        if (key === 'EMAIL_FROM_ADDRESS') return '';
        return undefined;
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          MailgunEmailAdapter,
          { provide: LoggerService, useValue: mockLogger },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: HttpClientService, useValue: mockHttpClient },
        ],
      }).compile();

      const noSenderAdapter =
        module.get<MailgunEmailAdapter>(MailgunEmailAdapter);

      await expect(
        noSenderAdapter.send({
          to: 'user@example.com',
          subject: 'Test',
          html: '<p>Test</p>',
        }),
      ).rejects.toThrow(
        '[Mailgun] Cannot send email: sender address is missing. Configure EMAIL_FROM_ADDRESS.',
      );
      expect(mockHttpClient.post).not.toHaveBeenCalled();
    });

    it('should throw when html body is missing', async () => {
      await expect(
        adapter.send({
          to: 'user@example.com',
          subject: 'Test',
          html: '',
        }),
      ).rejects.toThrow(
        '[Mailgun] Cannot send email: html body is missing or empty',
      );

      expect(mockHttpClient.post).not.toHaveBeenCalled();
    });

    it('should log and rethrow delivery error when axios post fails', async () => {
      const networkError = new Error('Mailgun connection refused');
      mockHttpClient.post.mockRejectedValueOnce(networkError);

      await expect(
        adapter.send({
          to: 'user@example.com',
          subject: 'Test',
          html: '<p>Test</p>',
        }),
      ).rejects.toThrow('Email delivery failed: Mailgun connection refused');

      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Email send failed',
        expect.objectContaining({
          provider: 'mailgun',
          step: 'send',
        }),
      );
    });

    it('applies payload.timeoutMs override when provided', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: { id: '<mailgun-fast>' },
      });

      await adapter.send({
        to: 'user@example.com',
        subject: 'Fast Test',
        html: '<p>Test</p>',
        timeoutMs: 2500,
      });

      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://api.mailgun.net/v3/mg.breathaway.com/messages',
        expect.anything(),
        expect.objectContaining({ timeout: 2500 }),
      );
    });

    it('appends h:-prefixed FormData fields when custom headers are provided', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: { id: '<mailgun-unsub>' },
      });

      await adapter.send({
        to: 'user@example.com',
        subject: 'Update',
        html: '<p>Update</p>',
        headers: {
          'List-Unsubscribe':
            '<https://api.breathaway.app/api/v1/preferences/unsubscribe?token=abc>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });

      const postedForm = mockHttpClient.post.mock.calls[0][1] as {
        getBuffer: () => Buffer;
      };
      const formBody = postedForm.getBuffer().toString('utf8');
      expect(formBody).toContain('name="h:List-Unsubscribe"');
      expect(formBody).toContain(
        '<https://api.breathaway.app/api/v1/preferences/unsubscribe?token=abc>',
      );
      expect(formBody).toContain('name="h:List-Unsubscribe-Post"');
      expect(formBody).toContain('List-Unsubscribe=One-Click');
    });
  });
});
