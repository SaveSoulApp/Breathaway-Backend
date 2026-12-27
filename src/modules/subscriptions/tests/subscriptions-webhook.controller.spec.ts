import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { THROTTLER_SKIP } from '@nestjs/throttler/dist/throttler.constants';
import {
  CurrencyCode,
  StorePlatform,
  SubscriptionEventType,
} from '@prisma/client';

import { SKIP_CLIENT_IDENTITY_META } from '@common/guards/client-identity.guard';
import { GcpOidcAuthGuard } from '@common/guards/gcp-oidc-auth.guard';
import { LoggerService } from '@core/logger';

import { AppleSubscriptionService } from '../services/apple-subscription.service';
import { GoogleSubscriptionService } from '../services/google-subscription.service';
import { SubscriptionsService } from '../services/subscriptions.service';
import { SubscriptionsWebhookController } from '../subscriptions-webhook.controller';

describe('SubscriptionsWebhookController', () => {
  let controller: SubscriptionsWebhookController;
  let subscriptionsService: jest.Mocked<SubscriptionsService>;
  let appleService: jest.Mocked<AppleSubscriptionService>;
  let googleService: jest.Mocked<GoogleSubscriptionService>;
  let configService: { get: jest.Mock };

  const mockLoggerService = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  };

  beforeEach(async () => {
    const mockSubscriptionsService = {
      findSubscriptionByStoreTransaction: jest.fn(),
      handleRenewal: jest.fn(),
      handleCancellation: jest.fn(),
      handleGracePeriod: jest.fn(),
      handleBillingRecovery: jest.fn(),
      handleRevocation: jest.fn(),
      handleExpiry: jest.fn(),
    };

    const mockAppleService = {
      parseNotification: jest.fn(),
      mapNotificationType: jest.fn(),
    };

    const mockGoogleService = {
      parseNotification: jest.fn(),
      mapNotificationType: jest.fn(),
      verifyPurchase: jest.fn(),
    };

    configService = {
      get: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SubscriptionsWebhookController],
      providers: [
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: SubscriptionsService, useValue: mockSubscriptionsService },
        { provide: AppleSubscriptionService, useValue: mockAppleService },
        { provide: GoogleSubscriptionService, useValue: mockGoogleService },
        { provide: ConfigService, useValue: configService },
      ],
    })
      .overrideGuard(GcpOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<SubscriptionsWebhookController>(
      SubscriptionsWebhookController,
    );
    subscriptionsService = module.get(SubscriptionsService);
    appleService = module.get(AppleSubscriptionService);
    googleService = module.get(GoogleSubscriptionService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Security and Guard Configuration', () => {
    it('should have SkipClientIdentity decorator applied to controller', () => {
      const isSkipped = Reflect.getMetadata(
        SKIP_CLIENT_IDENTITY_META,
        SubscriptionsWebhookController,
      );
      expect(isSkipped).toBe(true);
    });

    it('should have GcpOidcAuthGuard applied to handleGoogleNotification', () => {
      const guards = Reflect.getMetadata(
        '__guards__',
        controller.handleGoogleNotification,
      );
      expect(guards).toBeDefined();
      expect(guards).toContain(GcpOidcAuthGuard);
    });

    it('should not have GcpOidcAuthGuard applied to handleAppleNotification', () => {
      const guards =
        Reflect.getMetadata('__guards__', controller.handleAppleNotification) ||
        [];
      expect(guards).not.toContain(GcpOidcAuthGuard);
    });
  });

  describe('handleAppleNotification', () => {
    const appleDto = { signedPayload: 'mock-signed-jws-payload' };

    it('should successfully parse JWS, resolve currency, route event to handleRenewal, and return status ok', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'DID_RENEW',
        subtype: undefined,
        transactionInfo: {
          originalTransactionId: 'orig-tx-123',
          transactionId: 'tx-123',
          productId: 'premium-monthly',
          purchaseDate: 1719568800000,
          expiresDate: 1722160800000,
          currency: 'USD',
          price: 9990,
          storefront: 'USA',
        },
        renewalInfo: {
          autoRenewProductId: 'premium-monthly',
          autoRenewStatus: 1,
        },
        rawPayload: { outer: true },
      };

      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.RENEWAL,
      );
      subscriptionsService.handleRenewal.mockResolvedValue({
        id: 'sub-id',
      } as any);

      // Act
      const result = await controller.handleAppleNotification(appleDto);

      // Assert
      expect(result).toEqual({ status: 'ok' });
      expect(appleService.parseNotification).toHaveBeenCalledWith(
        'mock-signed-jws-payload',
      );
      expect(appleService.mapNotificationType).toHaveBeenCalledWith(
        'DID_RENEW',
        undefined,
      );
      expect(subscriptionsService.handleRenewal).toHaveBeenCalledWith({
        storeTransactionId: 'orig-tx-123',
        storePlatform: StorePlatform.APPLE,
        newPeriodStart: new Date(1719568800000),
        newPeriodEnd: new Date(1722160800000),
        rawPayload: { outer: true },
        storeEventId: 'tx-123',
      });
    });

    it('should log error and return status error if processing throws', async () => {
      // Arrange
      appleService.parseNotification.mockImplementation(() => {
        throw new Error('JWS Parse Fail');
      });

      // Act
      const result = await controller.handleAppleNotification(appleDto);

      // Assert
      expect(result).toEqual({ status: 'error' });
      expect(mockLoggerService.forContext().error).toHaveBeenCalledWith(
        'Failed to process Apple notification',
        expect.objectContaining({
          step: 'handle_apple_notification',
          err: expect.objectContaining({ message: 'JWS Parse Fail' }),
        }),
      );
    });

    it('should route INITIAL_PURCHASE to findSubscriptionByStoreTransaction and handle idempotency', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'SUBSCRIBED',
        subtype: 'INITIAL_BUY',
        transactionInfo: {
          originalTransactionId: 'orig-tx-123',
          transactionId: 'tx-123',
          productId: 'premium-monthly',
          purchaseDate: 1719568800000,
          expiresDate: 1722160800000,
        },
        rawPayload: {},
      };

      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.INITIAL_PURCHASE,
      );
      subscriptionsService.findSubscriptionByStoreTransaction.mockResolvedValue(
        { id: 'existing-sub' } as any,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(
        subscriptionsService.findSubscriptionByStoreTransaction,
      ).toHaveBeenCalledWith('orig-tx-123');
    });

    it('should route CANCELLATION to handleCancellation', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'DID_CHANGE_RENEWAL_STATUS',
        subtype: 'AUTO_RENEW_DISABLED',
        transactionInfo: { originalTransactionId: 'orig-tx-123' },
        rawPayload: {},
      };
      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.CANCELLATION,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(subscriptionsService.handleCancellation).toHaveBeenCalledWith(
        expect.objectContaining({ storeTransactionId: 'orig-tx-123' }),
      );
    });

    it('should route GRACE_PERIOD_ENTERED to handleGracePeriod', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'DID_FAIL_TO_RENEW',
        transactionInfo: { originalTransactionId: 'orig-tx-123' },
        rawPayload: {},
      };
      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.GRACE_PERIOD_ENTERED,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(subscriptionsService.handleGracePeriod).toHaveBeenCalledWith(
        expect.objectContaining({ storeTransactionId: 'orig-tx-123' }),
      );
    });

    it('should route BILLING_RECOVERY to handleBillingRecovery', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'DID_CHANGE_RENEWAL_STATUS',
        subtype: 'AUTO_RENEW_ENABLED',
        transactionInfo: {
          originalTransactionId: 'orig-tx-123',
          expiresDate: 1722160800000,
        },
        rawPayload: {},
      };
      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.BILLING_RECOVERY,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(subscriptionsService.handleBillingRecovery).toHaveBeenCalledWith(
        expect.objectContaining({
          storeTransactionId: 'orig-tx-123',
          newPeriodEnd: new Date(1722160800000),
        }),
      );
    });

    it('should route REVOCATION to handleRevocation', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'REVOKE',
        transactionInfo: { originalTransactionId: 'orig-tx-123' },
        rawPayload: {},
      };
      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.REVOCATION,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(subscriptionsService.handleRevocation).toHaveBeenCalledWith(
        expect.objectContaining({ storeTransactionId: 'orig-tx-123' }),
      );
    });

    it('should route EXPIRY to handleExpiry', async () => {
      // Arrange
      const mockNotification = {
        notificationType: 'EXPIRED',
        transactionInfo: { originalTransactionId: 'orig-tx-123' },
        rawPayload: {},
      };
      appleService.parseNotification.mockReturnValue(mockNotification as any);
      appleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.EXPIRY,
      );

      // Act
      await controller.handleAppleNotification(appleDto);

      // Assert
      expect(subscriptionsService.handleExpiry).toHaveBeenCalledWith(
        'orig-tx-123',
        StorePlatform.APPLE,
      );
    });
  });

  describe('handleGoogleNotification', () => {
    const googleDto = {
      message: {
        data: 'mock-base64-pubsub-data',
        messageId: 'google-msg-id-111',
      },
      subscription: 'mock-subscription-topic',
    };

    it('should return ignored status if no subscriptionNotification is found', async () => {
      // Arrange
      googleService.parseNotification.mockReturnValue({
        packageName: 'com.breathaway.app',
        eventTimeMillis: '1719568800000',
      } as any);

      // Act
      const result = await controller.handleGoogleNotification(googleDto);

      // Assert
      expect(result).toEqual({ status: 'ignored' });
      expect(googleService.verifyPurchase).not.toHaveBeenCalled();
    });

    it('should return verification_failed if verifyPurchase throws', async () => {
      // Arrange
      const notification = {
        packageName: 'com.breathaway.app',
        subscriptionNotification: {
          subscriptionId: 'premium-monthly',
          purchaseToken: 'g-token-123',
          notificationType: 2,
        },
      };
      googleService.parseNotification.mockReturnValue(notification as any);
      googleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.RENEWAL,
      );
      googleService.verifyPurchase.mockRejectedValue(new Error('Auth failed'));

      // Act
      const result = await controller.handleGoogleNotification(googleDto);

      // Assert
      expect(result).toEqual({ status: 'verification_failed' });
      expect(mockLoggerService.forContext().warn).toHaveBeenCalledWith(
        'Failed to verify Google purchase — skipping event',
        expect.objectContaining({
          purchaseToken: 'g-token-123',
          step: 'handle_google_notification',
        }),
      );
    });

    it('should successfully verify, resolve currency, route event to handleRenewal, and return status ok', async () => {
      // Arrange
      const notification = {
        packageName: 'com.breathaway.app',
        subscriptionNotification: {
          subscriptionId: 'premium-monthly',
          purchaseToken: 'g-token-123',
          notificationType: 2,
        },
      };
      const purchaseDetails = {
        kind: 'androidpublisher#subscriptionPurchaseV2',
        startTime: '2026-06-28T00:00:00Z',
        expiryTime: '2026-07-28T00:00:00Z',
        priceCurrencyCode: 'EUR',
        priceAmountMicros: '8990000',
        countryCode: 'FR',
      };

      googleService.parseNotification.mockReturnValue(notification as any);
      googleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.RENEWAL,
      );
      googleService.verifyPurchase.mockResolvedValue(purchaseDetails as any);
      subscriptionsService.handleRenewal.mockResolvedValue({
        id: 'sub-id',
      } as any);

      // Act
      const result = await controller.handleGoogleNotification(googleDto);

      // Assert
      expect(result).toEqual({ status: 'ok' });
      expect(googleService.verifyPurchase).toHaveBeenCalledWith(
        'com.breathaway.app',
        'premium-monthly',
        'g-token-123',
      );
      expect(subscriptionsService.handleRenewal).toHaveBeenCalledWith({
        storeTransactionId: 'g-token-123',
        storePlatform: StorePlatform.GOOGLE,
        newPeriodStart: new Date('2026-06-28T00:00:00Z'),
        newPeriodEnd: new Date('2026-07-28T00:00:00Z'),
        rawPayload: notification,
        storeEventId: 'google-msg-id-111',
      });
    });

    it('should log error and return status error if general processing fails', async () => {
      // Arrange
      googleService.parseNotification.mockImplementation(() => {
        throw new Error('Base64 error');
      });

      // Act
      const result = await controller.handleGoogleNotification(googleDto);

      // Assert
      expect(result).toEqual({ status: 'error' });
    });

    it('should reject Google Play testPurchase webhooks in production environments', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'NODE_ENV' ? 'production' : undefined,
      );
      googleService.parseNotification.mockReturnValue({
        packageName: 'com.breathaway.app',
        subscriptionNotification: {
          subscriptionId: 'premium-monthly',
          purchaseToken: 'g-token-test',
          notificationType: 2,
        },
      } as any);
      googleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.RENEWAL,
      );
      googleService.verifyPurchase.mockResolvedValue({
        startTime: '2026-06-28T00:00:00Z',
        expiryTime: '2026-07-28T00:00:00Z',
        testPurchase: {},
      } as any);

      const result = await controller.handleGoogleNotification(googleDto);

      expect(result).toEqual({ status: 'rejected_test_purchase' });
      expect(subscriptionsService.handleRenewal).not.toHaveBeenCalled();
    });

    it('should return invalid_dates when Google Play response omits expiryTime', async () => {
      googleService.parseNotification.mockReturnValue({
        packageName: 'com.breathaway.app',
        subscriptionNotification: {
          subscriptionId: 'premium-monthly',
          purchaseToken: 'g-token-missing-exp',
          notificationType: 2,
        },
      } as any);
      googleService.mapNotificationType.mockReturnValue(
        SubscriptionEventType.RENEWAL,
      );
      googleService.verifyPurchase.mockResolvedValue({
        startTime: '2026-06-28T00:00:00Z',
      } as any);

      const result = await controller.handleGoogleNotification(googleDto);

      expect(result).toEqual({ status: 'invalid_dates' });
      expect(subscriptionsService.handleRenewal).not.toHaveBeenCalled();
    });
  });

  describe('Rate Limiting Verification', () => {
    it('should bypass throttlers on OIDC-guarded Google RTDN webhook and throttle Apple JWS webhook', () => {
      const reflector = new Reflector();
      const googleHandler =
        SubscriptionsWebhookController.prototype.handleGoogleNotification;
      const appleHandler =
        SubscriptionsWebhookController.prototype.handleAppleNotification;

      expect(reflector.get(THROTTLER_SKIP + 'default', googleHandler)).toBe(
        true,
      );
      expect(reflector.get(THROTTLER_SKIP + 'short', googleHandler)).toBe(true);
      expect(reflector.get(THROTTLER_SKIP + 'medium', googleHandler)).toBe(
        true,
      );
      expect(reflector.get(THROTTLER_SKIP + 'long', googleHandler)).toBe(true);

      expect(
        reflector.get(THROTTLER_SKIP + 'default', appleHandler),
      ).toBeUndefined();
      expect(
        reflector.get(THROTTLER_SKIP + 'short', appleHandler),
      ).toBeUndefined();
    });
  });
});
