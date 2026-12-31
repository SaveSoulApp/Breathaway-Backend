import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { mockDeep, MockProxy } from 'jest-mock-extended';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';
import { EmailAdapterError } from '@modules/notifications/email/adapters/email-error.util';
import { SendGridEmailAdapter } from '@modules/notifications/email/adapters/sendgrid.email.adapter';

describe('SendGridEmailAdapter', () => {
  let adapter: SendGridEmailAdapter;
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
        case 'SENDGRID_API_KEY':
          return 'SG.test-api-key';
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
        SendGridEmailAdapter,
        { provide: LoggerService, useValue: mockLogger },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: HttpClientService, useValue: mockHttpClient },
      ],
    }).compile();

    adapter = module.get<SendGridEmailAdapter>(SendGridEmailAdapter);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('initialization', () => {
    it('should log warnings when SENDGRID_API_KEY or EMAIL_FROM_ADDRESS is missing', async () => {
      mockConfigService.get.mockReturnValue(undefined);

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          SendGridEmailAdapter,
          { provide: LoggerService, useValue: mockLogger },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: HttpClientService, useValue: mockHttpClient },
        ],
      }).compile();

      module.get<SendGridEmailAdapter>(SendGridEmailAdapter);

      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'SENDGRID_API_KEY is not configured — SendGrid adapter will fail at send time',
        { step: 'init_config_warning' },
      );
      expect(contextualLogger.warn).toHaveBeenCalledWith(
        'EMAIL_FROM_ADDRESS is not configured — SendGrid adapter will fail at send time',
        { step: 'init_config_warning' },
      );
    });
  });

  describe('send', () => {
    it('should post email payload via HttpClientService with masked recipient logging', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 202,
        headers: { 'x-message-id': 'sg_msg_123' },
      });

      const result = await adapter.send({
        to: 'recipient@example.com',
        subject: 'Hello',
        html: '<p>Hello world</p>',
      });

      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://api.sendgrid.com/v3/mail/send',
        {
          personalizations: [{ to: [{ email: 'recipient@example.com' }] }],
          from: {
            email: 'no-reply@breathaway.com',
            name: 'BreathAway',
          },
          subject: 'Hello',
          content: [{ type: 'text/html', value: '<p>Hello world</p>' }],
        },
        {
          headers: {
            Authorization: 'Bearer SG.test-api-key',
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        },
      );
      expect(result).toEqual({
        messageId: 'sg_msg_123',
        httpStatus: 202,
        fromAddress: 'no-reply@breathaway.com',
      });
      expect(contextualLogger.log).toHaveBeenCalledWith(
        'Email sent successfully',
        {
          provider: 'sendgrid',
          recipient: 'r••••t@example.com',
          step: 'complete',
        },
      );
    });

    it('should isolate apiKeyOverride and timeoutMs per request', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 202,
        headers: {},
      });

      await adapter.send({
        to: 'ops@breathaway.app',
        subject: 'Verify',
        html: '<p>Verify</p>',
        apiKeyOverride: 'SG.live-override',
        timeoutMs: 2500,
      });

      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://api.sendgrid.com/v3/mail/send',
        expect.anything(),
        {
          headers: {
            Authorization: 'Bearer SG.live-override',
            'Content-Type': 'application/json',
          },
          timeout: 2500,
        },
      );
    });

    it('should throw when recipient, API key, or sender address is missing', async () => {
      await expect(
        adapter.send({
          to: '',
          subject: 'Test',
          html: '<p>Test</p>',
        }),
      ).rejects.toThrow(
        '[SendGrid] Cannot send email: recipient address is missing',
      );

      mockConfigService.get.mockReturnValue('');
      const noSenderModule = await Test.createTestingModule({
        providers: [
          { provide: ClsService, useValue: { get: jest.fn() } },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          SendGridEmailAdapter,
          { provide: LoggerService, useValue: mockLogger },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: HttpClientService, useValue: mockHttpClient },
        ],
      }).compile();
      const noKeyAdapter =
        noSenderModule.get<SendGridEmailAdapter>(SendGridEmailAdapter);

      await expect(
        noKeyAdapter.send({
          to: 'user@example.com',
          subject: 'Test',
          html: '<p>Test</p>',
        }),
      ).rejects.toThrow(
        '[SendGrid] Cannot send email: SENDGRID_API_KEY is not configured',
      );

      await expect(
        noKeyAdapter.send({
          to: 'user@example.com',
          subject: 'Test',
          html: '<p>Test</p>',
          apiKeyOverride: 'SG.override',
        }),
      ).rejects.toThrow(
        '[SendGrid] Cannot send email: sender address is missing. Configure EMAIL_FROM_ADDRESS.',
      );
    });

    it('should log masked recipient, serialize error, and throw EmailAdapterError on HTTP failure', async () => {
      mockHttpClient.post.mockRejectedValueOnce({
        isAxiosError: true,
        message: 'Request failed with status code 403',
        response: {
          status: 403,
          data: { message: 'Sender identity not verified' },
        },
      });

      await expect(
        adapter.send({
          to: 'recipient@example.com',
          subject: 'Hello',
          html: '<p>Hello world</p>',
        }),
      ).rejects.toThrow(EmailAdapterError);

      expect(contextualLogger.error).toHaveBeenCalledWith(
        'Email send failed',
        expect.objectContaining({
          provider: 'sendgrid',
          recipient: 'r••••t@example.com',
          step: 'send',
        }),
      );
    });

    it('forwards custom headers such as List-Unsubscribe when provided', async () => {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 202,
        headers: { 'x-message-id': 'sg_unsub' },
      });

      const headers = {
        'List-Unsubscribe':
          '<https://api.breathaway.app/api/v1/preferences/unsubscribe?token=abc>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      };

      await adapter.send({
        to: 'recipient@example.com',
        subject: 'Update',
        html: '<p>Update</p>',
        headers,
      });

      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://api.sendgrid.com/v3/mail/send',
        expect.objectContaining({ headers }),
        expect.anything(),
      );
    });
  });
});
