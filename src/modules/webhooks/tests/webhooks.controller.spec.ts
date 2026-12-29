import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { THROTTLER_SKIP } from '@nestjs/throttler/dist/throttler.constants';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';

import { MetaWebhookDto, RevenueCatWebhookRequestDto } from '../dto';
import { MetaWebhookIntent } from '../enums/meta-webhook-intent.enum';
import {
  CashfreeWebhookGuard,
  MetaWebhookGuard,
  RazorpayWebhookGuard,
  RevenueCatWebhookGuard,
  StripeWebhookGuard,
} from '../guards';
import { CashfreePaymentHandler } from '../handlers/cashfree-payment.handler';
import { RazorpayPaymentHandler } from '../handlers/razorpay-payment.handler';
import { StripePaymentHandler } from '../handlers/stripe-payment.handler';
import { MetaWebhookResult } from '../interfaces/meta-webhook-result.interface';
import { WebhooksController } from '../webhooks.controller';
import { WebhooksService } from '../webhooks.service';

describe('WebhooksController', () => {
  let controller: WebhooksController;
  let service: jest.Mocked<WebhooksService>;
  let contextualLogger: {
    log: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
    debug: jest.Mock;
    verbose: jest.Mock;
  };

  beforeEach(async () => {
    contextualLogger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    };

    const logger = {
      forContext: jest.fn().mockReturnValue(contextualLogger),
    };

    const mockService = {
      verifyMetaWebhook: jest.fn(),
      parseMetaWebhook: jest.fn(),
      handleMetaWebhookEvents: jest.fn(),
      parseRevenueCatWebhook: jest.fn(),
      handlePurchaseEvent: jest.fn(),
    };

    const mockRazorpayHandler = {
      canHandle: jest.fn().mockReturnValue(true),
      handle: jest.fn().mockResolvedValue(undefined),
    };

    const mockCashfreeHandler = {
      canHandle: jest.fn().mockReturnValue(true),
      handle: jest.fn().mockResolvedValue(undefined),
    };

    const mockStripeHandler = {
      canHandle: jest.fn().mockReturnValue(true),
      handle: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: WebhooksService, useValue: mockService },
        { provide: RazorpayPaymentHandler, useValue: mockRazorpayHandler },
        { provide: CashfreePaymentHandler, useValue: mockCashfreeHandler },
        { provide: StripePaymentHandler, useValue: mockStripeHandler },
        { provide: LoggerService, useValue: logger },
      ],
    })
      .overrideGuard(RevenueCatWebhookGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(RazorpayWebhookGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(CashfreeWebhookGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(StripeWebhookGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .overrideGuard(MetaWebhookGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .compile();

    controller = module.get<WebhooksController>(WebhooksController);
    service = module.get(WebhooksService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('verifyWebhook', () => {
    it('should pass query params to the service and return the result', () => {
      const mode = 'subscribe';
      const token = 'my_verify_token';
      const challenge = '1158201444';

      service.verifyMetaWebhook.mockReturnValue(challenge);

      const result = controller.verifyWebhook(mode, token, challenge);

      expect(service.verifyMetaWebhook).toHaveBeenCalledWith(
        mode,
        token,
        challenge,
      );
      expect(result).toBe(challenge);
    });

    it('should propagate ForbiddenException when service verification fails', () => {
      const mode = 'subscribe';
      const token = 'wrong_token';
      const challenge = '1158201444';

      service.verifyMetaWebhook.mockImplementation(() => {
        throw new ForbiddenException('Meta webhook verification failed');
      });

      expect(() => controller.verifyWebhook(mode, token, challenge)).toThrow(
        ForbiddenException,
      );

      expect(service.verifyMetaWebhook).toHaveBeenCalledWith(
        mode,
        token,
        challenge,
      );
    });
  });

  describe('handleMetaWebhook', () => {
    it('should parse webhook payload, handle events and return EVENT_RECEIVED', async () => {
      const payload: MetaWebhookDto = {
        object: 'instagram',
        entry: [
          {
            id: '12345',
            time: 1234567890,
            messaging: [
              {
                sender: { id: 'sender-1' },
                recipient: { id: 'recipient-1' },
                timestamp: 1234567890,
                message: { mid: 'mid-1', text: 'hello' },
              },
            ],
          },
        ],
      };

      const parsedResults: MetaWebhookResult[] = [
        {
          intent: MetaWebhookIntent.MESSAGE,
          platform: 'instagram',
          entryId: '12345',
          messages: [
            {
              senderId: 'sender-1',
              recipientId: 'recipient-1',
              messageId: 'mid-1',
              text: 'hello',
              timestamp: 1234567890,
            },
          ],
        },
      ];

      service.parseMetaWebhook.mockReturnValue(parsedResults);
      service.handleMetaWebhookEvents.mockResolvedValue(undefined);

      const result = await controller.handleMetaWebhook(payload);

      expect(contextualLogger.debug).toHaveBeenCalledWith(
        'Meta webhook received',
        { object: payload.object },
      );
      expect(service.parseMetaWebhook).toHaveBeenCalledWith(payload);
      expect(service.handleMetaWebhookEvents).toHaveBeenCalledWith(
        parsedResults,
      );
      expect(result).toBe('EVENT_RECEIVED');
    });
  });

  describe('handleRevenueCatWebhook', () => {
    it('should parse payload, dispatch purchase event, and return status ok', async () => {
      // Arrange
      const dto: RevenueCatWebhookRequestDto = {
        api_version: '1.0',
        event: {
          id: 'evt-100',
          type: 'NON_RENEWING_PURCHASE',
          app_user_id: 'user-123',
          product_id: 'credit_pack_10',
          transaction_id: 'txn-100',
        },
      };

      const parsedEvent = {
        gateway: 'REVENUECAT' as any,
        providerEventType: 'NON_RENEWING_PURCHASE',
        gatewayTransactionId: 'txn-100',
        productId: 'credit_pack_10',
        environment: 'SANDBOX' as any,
      } as any;

      service.parseRevenueCatWebhook.mockReturnValue(parsedEvent);
      service.handlePurchaseEvent.mockResolvedValue(undefined);

      // Act
      const result = await controller.handleRevenueCatWebhook(dto);

      // Assert
      expect(service.parseRevenueCatWebhook).toHaveBeenCalledWith(dto);
      expect(service.handlePurchaseEvent).toHaveBeenCalledWith(parsedEvent);
      expect(result).toEqual({ status: 'ok' });
    });

    it('should answer status ok even for test events when parsed event is dispatched', async () => {
      // Arrange
      const dto: RevenueCatWebhookRequestDto = {
        api_version: '1.0',
        event: {
          id: 'evt-test',
          type: 'TEST',
          app_user_id: 'test-user',
        },
      };

      const parsedEvent = {
        gateway: 'REVENUECAT' as any,
        providerEventType: 'TEST',
        gatewayTransactionId: null,
        productId: null,
        environment: 'SANDBOX' as any,
      } as any;

      service.parseRevenueCatWebhook.mockReturnValue(parsedEvent);
      service.handlePurchaseEvent.mockResolvedValue(undefined);

      // Act
      const result = await controller.handleRevenueCatWebhook(dto);

      // Assert
      expect(service.parseRevenueCatWebhook).toHaveBeenCalledWith(dto);
      expect(service.handlePurchaseEvent).toHaveBeenCalledWith(parsedEvent);
      expect(result).toEqual({ status: 'ok' });
    });
  });

  describe('handleRazorpayWebhook', () => {
    it('should invoke razorpayPaymentHandler when it can handle the event', async () => {
      // Arrange
      const dto = {
        event: 'payment.captured',
        entity: 'event',
        payload: { payment: { entity: { id: 'pay_123' } } },
      } as any;

      const handler = (controller as any).razorpayPaymentHandler;

      // Act
      const result = await controller.handleRazorpayWebhook(dto);

      // Assert
      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ status: 'ok' });
    });

    it('should return ok without calling handle when handler cannot handle the event', async () => {
      // Arrange
      const dto = {
        event: 'unhandled.event',
        entity: 'event',
        payload: {},
      } as any;

      const handler = (controller as any).razorpayPaymentHandler;
      handler.canHandle.mockReturnValue(false);

      // Act
      const result = await controller.handleRazorpayWebhook(dto);

      // Assert
      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).not.toHaveBeenCalled();
      expect(result).toEqual({ status: 'ok' });
    });
  });

  describe('handleCashfreeWebhook', () => {
    it('should invoke cashfreePaymentHandler when it can handle the event', async () => {
      // Arrange
      const dto = {
        event_type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
          order: { order_id: 'order_123' },
          payment: { cf_payment_id: 'pay_123' },
        },
      } as any;

      const handler = (controller as any).cashfreePaymentHandler;

      // Act
      const result = await controller.handleCashfreeWebhook(dto);

      // Assert
      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ status: 'ok' });
    });

    it('should return ok without calling handle when handler cannot handle the event', async () => {
      // Arrange
      const dto = {
        event_type: 'UNHANDLED_EVENT',
        data: {},
      } as any;

      const handler = (controller as any).cashfreePaymentHandler;
      handler.canHandle.mockReturnValue(false);

      // Act
      const result = await controller.handleCashfreeWebhook(dto);

      // Assert
      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).not.toHaveBeenCalled();
      expect(result).toEqual({ status: 'ok' });
    });
  });

  describe('handleStripeWebhook', () => {
    it('should invoke stripePaymentHandler when it can handle the event', async () => {
      const dto = {
        id: 'evt_123',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_123', payment_intent: 'pi_123' } },
      } as any;

      const handler = (controller as any).stripePaymentHandler;

      const result = await controller.handleStripeWebhook(dto);

      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ status: 'ok' });
    });

    it('should return ok without calling handle when handler cannot handle the event', async () => {
      const dto = {
        id: 'evt_123',
        type: 'payment_intent.created',
        data: { object: {} },
      } as any;

      const handler = (controller as any).stripePaymentHandler;
      handler.canHandle.mockReturnValue(false);

      const result = await controller.handleStripeWebhook(dto);

      expect(handler.canHandle).toHaveBeenCalledWith(dto);
      expect(handler.handle).not.toHaveBeenCalled();
      expect(result).toEqual({ status: 'ok' });
    });
  });

  describe('Rate Limiting Verification', () => {
    it('should bypass throttlers only on signature-guarded POST webhooks and enforce throttling on GET /webhooks/meta', () => {
      const reflector = new Reflector();

      expect(
        reflector.get(
          THROTTLER_SKIP + 'default',
          WebhooksController.prototype.verifyWebhook,
        ),
      ).toBeUndefined();

      for (const handler of [
        WebhooksController.prototype.handleMetaWebhook,
        WebhooksController.prototype.handleRevenueCatWebhook,
        WebhooksController.prototype.handleRazorpayWebhook,
        WebhooksController.prototype.handleCashfreeWebhook,
        WebhooksController.prototype.handleStripeWebhook,
      ]) {
        expect(reflector.get(THROTTLER_SKIP + 'default', handler)).toBe(true);
        expect(reflector.get(THROTTLER_SKIP + 'short', handler)).toBe(true);
        expect(reflector.get(THROTTLER_SKIP + 'medium', handler)).toBe(true);
        expect(reflector.get(THROTTLER_SKIP + 'long', handler)).toBe(true);
      }
    });
  });
});
