import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';

import { LiteAppWhatsAppAdapter } from '../../whatsapp/adapters/liteapp.whatsapp.adapter';

describe('LiteAppWhatsAppAdapter', () => {
  let adapter: LiteAppWhatsAppAdapter;
  let configService: ConfigService;

  const mockLogger = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    }),
  };

  const mockHttpClient = {
    get: jest.fn(),
    post: jest.fn(),
    isAxiosError: jest.fn(
      (err: unknown) =>
        (err as { isAxiosError?: boolean })?.isAxiosError === true,
    ),
  };

  const setupModule = async (envConfig: Record<string, string | undefined>) => {
    mockHttpClient.isAxiosError.mockImplementation(
      (err: unknown) =>
        (err as { isAxiosError?: boolean })?.isAxiosError === true,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LiteAppWhatsAppAdapter,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => envConfig[key]),
          },
        },
        { provide: LoggerService, useValue: mockLogger },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: HttpClientService, useValue: mockHttpClient },
      ],
    }).compile();

    adapter = module.get<LiteAppWhatsAppAdapter>(LiteAppWhatsAppAdapter);
    configService = module.get<ConfigService>(ConfigService);
  };

  beforeEach(() => {
    mockHttpClient.isAxiosError.mockImplementation(
      (err: unknown) =>
        (err as { isAxiosError?: boolean })?.isAxiosError === true,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('send', () => {
    it('should throw an error when LITEAPP_WHATSAPP_KEY is missing', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: undefined,
      });

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
        }),
      ).rejects.toThrow('LITEAPP_WHATSAPP_KEY is not configured');
    });

    it('should throw an error when recipient phone is missing', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      await expect(
        adapter.send({
          to: '',
          template: 'breathaway_new_match',
        }),
      ).rejects.toThrow('recipient phone number is missing');
    });

    it('should successfully post to LiteApp API and never retry on 200 OK', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: { messageId: 'wamid.abc==', status: 'accepted', final: false },
        },
      });

      const result = await adapter.send({
        to: '919876543210',
        template: 'breathaway_new_match',
        language: 'en',
      });

      expect(result).toEqual({
        messageId: 'wamid.abc==',
        status: 'accepted',
        final: false,
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(1);
      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://dev.liteapp.store/api/routes/plugins/whatsapp/send',
        {
          to: '919876543210',
          template: 'breathaway_new_match',
          language: 'en',
        },
        {
          headers: {
            Authorization: 'Bearer test-secret-key',
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        },
      );
    });

    it('should include optional params in payload when provided', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: { success: true },
      });

      await adapter.send({
        to: '919876543210',
        template: 'breathaway_like_sent',
        language: 'en',
        params: { buttonUrlVariable: 'alerts' },
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(1);
      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://dev.liteapp.store/api/routes/plugins/whatsapp/send',
        {
          to: '919876543210',
          template: 'breathaway_like_sent',
          language: 'en',
          buttonUrlVariable: 'alerts',
        },
        expect.any(Object),
      );
    });

    it('should retry once when receiving HTTP 429 with Retry-After header', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      const rateLimitError = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: { 'retry-after': '0' },
          data: { error: 'Too many requests' },
        },
      };

      mockHttpClient.post
        .mockRejectedValueOnce(rateLimitError)
        .mockResolvedValueOnce({ status: 200, data: { success: true } });

      await adapter.send({
        to: '919876543210',
        template: 'breathaway_new_match',
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(2);
    });

    it('should fail fast on HTTP 429 without sleeping when skipRateLimitRetries is true', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.post.mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 429,
          headers: { 'retry-after': '8' },
          data: { error: 'Too many requests' },
        },
      });

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
          skipRateLimitRetries: true,
        }),
      ).rejects.toMatchObject({
        retryKind: 'RATE_LIMIT',
        httpStatus: 429,
        errorCode: '429',
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(1);
    });

    it('should retry once when receiving HTTP 429 with title-cased Retry-After header or header getter', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      const rateLimitErrorTitleCase = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: { 'Retry-After': '0' },
          data: { error: 'Too many requests' },
        },
      };

      mockHttpClient.post
        .mockRejectedValueOnce(rateLimitErrorTitleCase)
        .mockResolvedValueOnce({ status: 200, data: { success: true } });

      await adapter.send({
        to: '919876543210',
        template: 'breathaway_new_match',
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(2);

      const rateLimitErrorGetter = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: {
            get: (key: string) => (key === 'retry-after' ? '0' : undefined),
          },
          data: { error: 'Too many requests' },
        },
      };

      mockHttpClient.post
        .mockRejectedValueOnce(rateLimitErrorGetter)
        .mockResolvedValueOnce({ status: 200, data: { success: true } });

      await adapter.send({
        to: '919876543210',
        template: 'breathaway_new_match',
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(4);
    });

    it('should fail after 3 inline retries when 429 persists', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      const rateLimitError = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: { 'retry-after': '0' },
          data: { error: 'Too many requests' },
        },
      };

      mockHttpClient.post
        .mockRejectedValueOnce(rateLimitError)
        .mockRejectedValueOnce(rateLimitError)
        .mockRejectedValueOnce(rateLimitError)
        .mockRejectedValueOnce(rateLimitError);

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining(
          'LiteApp WhatsApp delivery failed on retry',
        ),
        retryKind: 'RATE_LIMIT',
        httpStatus: 429,
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(4);
    });

    it('should defer 429 to RATE_LIMIT without sleeping when Retry-After exceeds inline budget', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      const rateLimitError = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: { 'retry-after': '30' },
          data: { error: 'Too many requests' },
        },
      };

      mockHttpClient.post.mockRejectedValueOnce(rateLimitError);

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
        }),
      ).rejects.toMatchObject({
        retryKind: 'RATE_LIMIT',
        httpStatus: 429,
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(1);
    });

    it('should classify temporary Meta errors (131000, 131016, 130429, 131056) as TRANSIENT_META', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.post.mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 500,
          data: {
            success: false,
            code: 'meta_rejected',
            error: 'Something went wrong',
            meta: { code: 131000, httpStatus: 500 },
          },
        },
      });

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
        }),
      ).rejects.toMatchObject({
        retryKind: 'TRANSIENT_META',
        errorCode: '131000',
      });
    });

    it('should log and classify permanent errors (e.g., 132001, 409) as PERMANENT', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://dev.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      const badRequestError = {
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            success: false,
            code: 'meta_rejected',
            error: 'Template name does not exist in the translation',
            meta: { code: 132001, httpStatus: 400 },
          },
        },
      };

      mockHttpClient.post.mockRejectedValueOnce(badRequestError);

      await expect(
        adapter.send({
          to: '919876543210',
          template: 'breathaway_new_match',
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('LiteApp WhatsApp delivery failed'),
        retryKind: 'PERMANENT',
        errorCode: '132001',
      });

      expect(mockHttpClient.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('getStatus', () => {
    it('should URL-encode messageId and return delivered for delivered/read final responses', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.get.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            messageId: 'wamid.HBgM==',
            status: 'delivered',
            final: true,
            sentAt: '2026-12-08T17:30:39.036Z',
            at: '2026-12-08T17:30:41.000Z',
          },
        },
      });

      const result = await adapter.getStatus('wamid.HBgM==');

      expect(mockHttpClient.get).toHaveBeenCalledWith(
        'https://www.liteapp.store/api/routes/plugins/whatsapp/send/status?messageId=wamid.HBgM%3D%3D',
        {
          headers: { Authorization: 'Bearer test-secret-key' },
          timeout: 10000,
        },
      );
      expect(result).toEqual({
        outcome: 'delivered',
        messageId: 'wamid.HBgM==',
        status: 'delivered',
        sentAt: '2026-12-08T17:30:39.036Z',
        at: '2026-12-08T17:30:41.000Z',
      });
    });

    it('should return retryable failed outcome for 131049 and non-retryable for other error codes', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.get.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            messageId: 'wamid.1',
            status: 'failed',
            final: true,
            error: {
              code: 131049,
              title: 'Healthy ecosystem engagement',
              details: 'Marketing cap',
            },
          },
        },
      });

      const capResult = await adapter.getStatus('wamid.1');
      expect(capResult).toMatchObject({
        outcome: 'failed',
        errorCode: 131049,
        retryable: true,
      });

      mockHttpClient.get.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            messageId: 'wamid.2',
            status: 'failed',
            final: true,
            error: { code: 131026, title: 'Message undeliverable' },
          },
        },
      });

      const permResult = await adapter.getStatus('wamid.2');
      expect(permResult).toMatchObject({
        outcome: 'failed',
        errorCode: 131026,
        retryable: false,
      });
    });

    it('should return pending for final=false, HTTP 500, or network errors', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.get.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            messageId: 'wamid.3',
            status: 'held_for_quality_assessment',
            final: false,
          },
        },
      });

      await expect(adapter.getStatus('wamid.3')).resolves.toMatchObject({
        outcome: 'pending',
        status: 'held_for_quality_assessment',
      });

      mockHttpClient.get.mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 500, data: { error: 'Internal error' } },
      });

      await expect(adapter.getStatus('wamid.3')).resolves.toMatchObject({
        outcome: 'pending',
        status: 'status_check_error',
      });
    });

    it('should return terminal_error for 404 message_not_found or 401/403', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'test-secret-key',
      });

      mockHttpClient.get.mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 404,
          data: {
            success: false,
            code: 'message_not_found',
            error: 'No message with that messageId was sent with this key',
          },
        },
      });

      await expect(adapter.getStatus('wamid.missing')).resolves.toMatchObject({
        outcome: 'terminal_error',
        httpStatus: 404,
        errorCode: 'message_not_found',
      });
    });
  });

  describe('per-call apiKey override', () => {
    it('uses payload.apiKey override instead of startup ConfigService key when provided', async () => {
      await setupModule({
        LITEAPP_WHATSAPP_URL: 'https://www.liteapp.store',
        LITEAPP_WHATSAPP_KEY: 'startup-key',
      });

      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            messageId: 'wamid.override',
            status: 'accepted',
            final: false,
          },
        },
      });

      const result = await adapter.send({
        to: '919876543210',
        template: 'breathaway_new_user_login',
        language: 'en',
        apiKey: 'live-secret-manager-key',
      });

      expect(result).toEqual({
        messageId: 'wamid.override',
        status: 'accepted',
        final: false,
      });
      expect(mockHttpClient.post).toHaveBeenCalledWith(
        'https://www.liteapp.store/api/routes/plugins/whatsapp/send',
        {
          to: '919876543210',
          template: 'breathaway_new_user_login',
          language: 'en',
        },
        expect.objectContaining({
          headers: {
            Authorization: 'Bearer live-secret-manager-key',
            'Content-Type': 'application/json',
          },
        }),
      );
    });
  });
});
