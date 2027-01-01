import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  CreditSource,
  CurrencyCode,
  Prisma,
  StorePlatform,
  SubscriptionEventType,
  SubscriptionStatus,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { AUDIT_LOG_EVENT } from '@modules/audit/constants/audit.constants';
import { AuditActionType } from '@modules/audit/dto';
import { CreditsService } from '@modules/credits/credits.service';

import {
  InvalidAppleJwsException,
  InvalidGooglePurchaseException,
  InvalidSubscriptionDatesException,
  SubscriptionNotFoundException,
} from '../application/exceptions';
import { AppleSubscriptionService } from '../services/apple-subscription.service';
import { GoogleSubscriptionService } from '../services/google-subscription.service';
import { SubscriptionPlansService } from '../services/subscription-plans.service';
import { SubscriptionsService } from '../services/subscriptions.service';

describe('SubscriptionsService', () => {
  let service: SubscriptionsService;
  let prisma: MockPrismaService;
  let creditsService: jest.Mocked<CreditsService>;
  let subscriptionPlansService: jest.Mocked<SubscriptionPlansService>;
  let appleSubscriptionService: jest.Mocked<AppleSubscriptionService>;
  let googleSubscriptionService: jest.Mocked<GoogleSubscriptionService>;
  let configService: jest.Mocked<ConfigService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;

  const userId = 'user-uuid-123';
  const subId = 'sub-uuid-abc';
  const storeTransactionId = 'store-tx-999';
  const storeProductId = 'prod-premium';

  const mockLogger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    event: jest.fn(),
  };

  const mockLoggerService = {
    forContext: jest.fn().mockReturnValue(mockLogger),
  };

  const mockPlan = {
    id: 'plan-uuid-111',
    name: 'Premium Plan',
    slug: 'premium',
    description: 'Premium access tier',
    appleProductId: 'apple-prod-premium',
    googleProductId: 'google-prod-premium',
    creditsGranted: 100,
    validityDays: 30,
    trialDurationDays: 0,
    sortOrder: 1,
    status: 'ACTIVE',
  };

  const mockSubscription = {
    id: subId,
    userId,
    planId: 'plan-uuid-111',
    status: SubscriptionStatus.ACTIVE,
    storePlatform: StorePlatform.APPLE,
    storeTransactionId,
    storeProductId,
    currentPeriodStart: new Date('2026-06-28T00:00:00Z'),
    currentPeriodEnd: new Date('2026-07-28T00:00:00Z'),
    expiresAt: new Date('2026-07-28T00:00:00Z'),
    autoRenewing: true,
    currencyCode: CurrencyCode.USD,
    pricePaid: 9.99 as any,
    countryCode: 'US',
    trialEnd: null as Date | null,
    createdAt: new Date('2026-06-28T00:00:00Z'),
    updatedAt: new Date('2026-06-28T00:00:00Z'),
    cancelledAt: null as Date | null,
    plan: mockPlan,
  };

  beforeEach(async () => {
    const mockCreditsService = {
      grantCredits: jest.fn().mockResolvedValue({ id: 'credit-grant-id' }),
    };

    const mockSubscriptionPlansService = {
      getPlanByStoreProductId: jest.fn().mockResolvedValue(mockPlan),
    };

    const mockAppleSubscriptionService = {
      parseNotification: jest.fn(),
      mapNotificationType: jest.fn(),
      verifyAndDecodeTransaction: jest.fn(),
      verifyAndDecodeJws: jest.fn(),
    };

    const mockGoogleSubscriptionService = {
      verifyPurchase: jest.fn(),
      mapNotificationType: jest.fn(),
      parseNotification: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'GOOGLE_PACKAGE_NAME') return 'com.breathaway.app';
        if (key === 'APPLE_BUNDLE_ID') return 'com.breathaway.app';
        return undefined;
      }),
    };

    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const mockClsService = {
      get: jest.fn().mockReturnValue('mock-ip'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionsService,
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: CreditsService, useValue: mockCreditsService },
        {
          provide: SubscriptionPlansService,
          useValue: mockSubscriptionPlansService,
        },
        {
          provide: AppleSubscriptionService,
          useValue: mockAppleSubscriptionService,
        },
        {
          provide: GoogleSubscriptionService,
          useValue: mockGoogleSubscriptionService,
        },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: ClsService, useValue: mockClsService },
      ],
    }).compile();

    service = module.get<SubscriptionsService>(SubscriptionsService);
    prisma = module.get(PrismaService);
    creditsService = module.get(CreditsService);
    subscriptionPlansService = module.get(SubscriptionPlansService);
    appleSubscriptionService = module.get(AppleSubscriptionService);
    googleSubscriptionService = module.get(GoogleSubscriptionService);
    configService = module.get(ConfigService);
    eventEmitter = module.get(EventEmitter2);

    // Standard Prisma mock transaction implementation
    prisma.$transaction.mockImplementation(async (callback: any) => {
      if (typeof callback === 'function') {
        return callback(prisma);
      }
      return callback;
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getActiveSubscription', () => {
    it('should query active or grace period subscription and return it', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);

      // Act
      const result = await service.getActiveSubscription(userId);

      // Assert
      expect(prisma.userSubscription.findFirst).toHaveBeenCalledWith({
        where: {
          userId,
          status: {
            in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.GRACE_PERIOD],
          },
        },
        include: { plan: { include: { prices: true } } },
        orderBy: { createdAt: 'desc' },
      });
      expect(result).toEqual(mockSubscription);
    });

    it('should return null if no active subscription is found', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(null);

      // Act
      const result = await service.getActiveSubscription(userId);

      // Assert
      expect(result).toBeNull();
    });
  });

  describe('getSubscriptionHistory', () => {
    it('should return all subscriptions for user including events ordered by createdAt desc', async () => {
      // Arrange
      prisma.userSubscription.findMany.mockResolvedValue([mockSubscription]);

      // Act
      const result = await service.getSubscriptionHistory(userId, 1, 20);

      // Assert
      expect(prisma.userSubscription.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 20,
        select: {
          id: true,
          status: true,
          storePlatform: true,
          storeTransactionId: true,
          currentPeriodStart: true,
          currentPeriodEnd: true,
          expiresAt: true,
          autoRenewing: true,
          cancelledAt: true,
          createdAt: true,
          updatedAt: true,
          plan: {
            select: {
              id: true,
              name: true,
              slug: true,
              creditsGranted: true,
              validityDays: true,
              trialDurationDays: true,
            },
          },
          events: {
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              eventType: true,
              storePlatform: true,
              storeEventId: true,
              createdAt: true,
            },
          },
        },
      });
      expect(result).toEqual([mockSubscription]);
    });
  });

  describe('verifyAndCreateSubscription', () => {
    const validAppleTxInfo = {
      originalTransactionId: storeTransactionId,
      transactionId: 'apple-tx-001',
      productId: storeProductId,
      purchaseDate: new Date('2026-06-28T00:00:00Z').getTime(),
      expiresDate: new Date('2026-07-28T00:00:00Z').getTime(),
      bundleId: 'com.breathaway.app',
      environment: 'Production',
      currency: 'USD',
      price: 9990,
      storefront: 'USA',
    };

    const validGooglePurchaseDetails = {
      kind: 'androidpublisher#subscriptionPurchaseV2',
      startTime: '2026-06-28T00:00:00Z',
      expiryTime: '2026-07-28T00:00:00Z',
      autoRenewing: true,
      priceCurrencyCode: 'USD',
      priceAmountMicros: '9990000',
      countryCode: 'US',
      acknowledgementState: 1,
    };

    describe('Apple StoreKit 2', () => {
      const appleDto = {
        storePlatform: StorePlatform.APPLE,
        productId: storeProductId,
        signedTransactionInfo: 'valid.jws.token',
      };

      it('should verify signedTransactionInfo, fetch plan, and provision subscription with credits', async () => {
        // Arrange
        appleSubscriptionService.verifyAndDecodeTransaction.mockReturnValue(
          validAppleTxInfo,
        );
        prisma.userSubscription.findFirst.mockResolvedValue(null);
        prisma.userSubscription.create.mockResolvedValue(mockSubscription);

        // Act
        const result = await service.verifyAndCreateSubscription(
          userId,
          appleDto,
        );

        // Assert
        expect(
          appleSubscriptionService.verifyAndDecodeTransaction,
        ).toHaveBeenCalledWith('valid.jws.token');
        expect(
          subscriptionPlansService.getPlanByStoreProductId,
        ).toHaveBeenCalledWith(StorePlatform.APPLE, storeProductId);
        expect(prisma.userSubscription.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              userId,
              storePlatform: StorePlatform.APPLE,
              storeTransactionId,
              storeProductId,
              currentPeriodStart: new Date(validAppleTxInfo.purchaseDate),
              currentPeriodEnd: new Date(validAppleTxInfo.expiresDate),
            }),
          }),
        );
        expect(creditsService.grantCredits).toHaveBeenCalled();
        expect(result).toEqual(mockSubscription);
      });

      it('should throw InvalidAppleJwsException if signedTransactionInfo is missing', async () => {
        // Arrange
        const missingJwsDto = {
          storePlatform: StorePlatform.APPLE,
          productId: storeProductId,
        };

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, missingJwsDto as any),
        ).rejects.toThrow(InvalidAppleJwsException);
      });

      it('should reject if appleSubscriptionService throws InvalidAppleJwsException', async () => {
        // Arrange
        appleSubscriptionService.verifyAndDecodeTransaction.mockImplementation(
          () => {
            throw new InvalidAppleJwsException(
              'Invalid Apple JWS: cryptographic verification failed',
            );
          },
        );

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, appleDto),
        ).rejects.toThrow(InvalidAppleJwsException);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
        expect(creditsService.grantCredits).not.toHaveBeenCalled();
      });

      it('should return existing subscription if already processed for same user (idempotency)', async () => {
        // Arrange
        appleSubscriptionService.verifyAndDecodeTransaction.mockReturnValue(
          validAppleTxInfo,
        );
        prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);

        // Act
        const result = await service.verifyAndCreateSubscription(
          userId,
          appleDto,
        );

        // Assert
        expect(prisma.userSubscription.findFirst).toHaveBeenCalledWith({
          where: { storePlatform: StorePlatform.APPLE, storeTransactionId },
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
        });
        expect(result).toEqual(mockSubscription);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
        expect(creditsService.grantCredits).not.toHaveBeenCalled();
      });

      it('should throw ConflictException if transaction is already claimed by a different user (anti-theft)', async () => {
        // Arrange
        appleSubscriptionService.verifyAndDecodeTransaction.mockReturnValue(
          validAppleTxInfo,
        );
        const differentUserSubscription = {
          ...mockSubscription,
          userId: 'other-victim-user-id',
        };
        prisma.userSubscription.findFirst.mockResolvedValue(
          differentUserSubscription,
        );

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, appleDto),
        ).rejects.toThrow(ConflictException);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
        expect(creditsService.grantCredits).not.toHaveBeenCalled();
      });

      it('should throw InvalidSubscriptionDatesException if Apple expiresDate <= purchaseDate', async () => {
        // Arrange
        appleSubscriptionService.verifyAndDecodeTransaction.mockReturnValue({
          ...validAppleTxInfo,
          purchaseDate: new Date('2026-07-28T00:00:00Z').getTime(),
          expiresDate: new Date('2026-06-28T00:00:00Z').getTime(),
        });
        prisma.userSubscription.findFirst.mockResolvedValue(null);

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, appleDto),
        ).rejects.toThrow(InvalidSubscriptionDatesException);
      });
    });

    describe('Google Play', () => {
      const googleDto = {
        storePlatform: StorePlatform.GOOGLE,
        productId: storeProductId,
        purchaseToken: 'google-purchase-token-xyz',
      };

      it('should verify purchase against Google Play Developer API and provision subscription with credits', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockResolvedValue(
          validGooglePurchaseDetails,
        );
        prisma.userSubscription.findFirst.mockResolvedValue(null);
        prisma.userSubscription.create.mockResolvedValue({
          ...mockSubscription,
          storePlatform: StorePlatform.GOOGLE,
          storeTransactionId: googleDto.purchaseToken,
        });

        // Act
        const result = await service.verifyAndCreateSubscription(
          userId,
          googleDto,
        );

        // Assert
        expect(googleSubscriptionService.verifyPurchase).toHaveBeenCalledWith(
          'com.breathaway.app',
          storeProductId,
          'google-purchase-token-xyz',
        );
        expect(
          subscriptionPlansService.getPlanByStoreProductId,
        ).toHaveBeenCalledWith(StorePlatform.GOOGLE, storeProductId);
        expect(prisma.userSubscription.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              userId,
              storePlatform: StorePlatform.GOOGLE,
              storeTransactionId: 'google-purchase-token-xyz',
              storeProductId,
              currentPeriodStart: new Date(
                validGooglePurchaseDetails.startTime,
              ),
              currentPeriodEnd: new Date(validGooglePurchaseDetails.expiryTime),
            }),
          }),
        );
        expect(creditsService.grantCredits).toHaveBeenCalled();
        expect(result.storeTransactionId).toBe(googleDto.purchaseToken);
      });

      it('should throw InvalidGooglePurchaseException if purchaseToken is missing', async () => {
        // Arrange
        const missingTokenDto = {
          storePlatform: StorePlatform.GOOGLE,
          productId: storeProductId,
        };

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, missingTokenDto as any),
        ).rejects.toThrow(InvalidGooglePurchaseException);
      });

      it('should throw InvalidGooglePurchaseException if Google API verification fails', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockRejectedValue(
          new Error('404 Not Found: Purchase token not recognized'),
        );
        prisma.userSubscription.findFirst.mockResolvedValue(null);

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(InvalidGooglePurchaseException);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
        expect(creditsService.grantCredits).not.toHaveBeenCalled();
      });

      it('should return existing subscription if already processed for same user (idempotency)', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockResolvedValue(
          validGooglePurchaseDetails,
        );
        prisma.userSubscription.findFirst.mockResolvedValue({
          ...mockSubscription,
          storeTransactionId: googleDto.purchaseToken,
        });

        // Act
        const result = await service.verifyAndCreateSubscription(
          userId,
          googleDto,
        );

        // Assert
        expect(googleSubscriptionService.verifyPurchase).toHaveBeenCalledWith(
          'com.breathaway.app',
          storeProductId,
          googleDto.purchaseToken,
        );
        expect(prisma.userSubscription.findFirst).toHaveBeenCalledWith({
          where: {
            storePlatform: StorePlatform.GOOGLE,
            storeTransactionId: googleDto.purchaseToken,
          },
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
        });
        expect(result.storeTransactionId).toBe(googleDto.purchaseToken);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
      });

      it('should throw ConflictException if Google purchase is already claimed by another user', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockResolvedValue(
          validGooglePurchaseDetails,
        );
        const differentUserSub = {
          ...mockSubscription,
          userId: 'victim-account-id',
          storeTransactionId: googleDto.purchaseToken,
        };
        prisma.userSubscription.findFirst.mockResolvedValue(differentUserSub);

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(ConflictException);
        expect(googleSubscriptionService.verifyPurchase).toHaveBeenCalledWith(
          'com.breathaway.app',
          storeProductId,
          googleDto.purchaseToken,
        );
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
      });

      it('should throw InvalidSubscriptionDatesException if Google expiryTime <= startTime', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockResolvedValue({
          ...validGooglePurchaseDetails,
          startTime: '2026-07-28T00:00:00Z',
          expiryTime: '2026-06-28T00:00:00Z',
        });
        prisma.userSubscription.findFirst.mockResolvedValue(null);

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(InvalidSubscriptionDatesException);
      });

      it('should throw InvalidSubscriptionDatesException if Google expiryTime is missing or unparseable', async () => {
        // Arrange
        googleSubscriptionService.verifyPurchase.mockResolvedValue({
          ...validGooglePurchaseDetails,
          startTime: '2026-06-28T00:00:00Z',
          expiryTime: 'unparseable-date-string',
        });
        prisma.userSubscription.findFirst.mockResolvedValue(null);

        // Act & Assert
        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(InvalidSubscriptionDatesException);
      });

      it('should reject Google Play purchase when authoritative lineItem productId mismatches dto.productId', async () => {
        googleSubscriptionService.verifyPurchase.mockResolvedValue({
          ...validGooglePurchaseDetails,
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          lineItems: [
            {
              productId: 'cheap_monthly_plan',
              expiryTime: '2026-07-28T00:00:00Z',
            },
          ],
        });

        await expect(
          service.verifyAndCreateSubscription(userId, {
            ...googleDto,
            productId: 'expensive_yearly_plan',
          }),
        ).rejects.toThrow(InvalidGooglePurchaseException);
        expect(prisma.userSubscription.create).not.toHaveBeenCalled();
      });

      it('should reject Google Play purchase when subscriptionState is not active', async () => {
        googleSubscriptionService.verifyPurchase.mockResolvedValue({
          ...validGooglePurchaseDetails,
          subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
        });

        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(InvalidGooglePurchaseException);
      });

      it('should reject Google Play testPurchase in production', async () => {
        const configService = (
          service as unknown as { configService: { get: jest.Mock } }
        ).configService;
        configService.get.mockImplementation((key: string) =>
          key === 'NODE_ENV' ? 'production' : undefined,
        );
        googleSubscriptionService.verifyPurchase.mockResolvedValue({
          ...validGooglePurchaseDetails,
          testPurchase: {},
        });

        await expect(
          service.verifyAndCreateSubscription(userId, googleDto),
        ).rejects.toThrow(InvalidGooglePurchaseException);
      });
    });
  });

  describe('handleInitialPurchase', () => {
    const params = {
      userId,
      storePlatform: StorePlatform.APPLE,
      storeTransactionId,
      storeProductId,
      purchaseDate: new Date('2026-06-28T00:00:00Z'),
      expiresDate: new Date('2026-07-28T00:00:00Z'),
      currencyCode: CurrencyCode.USD,
      pricePaid: 9.99,
      countryCode: 'US',
      rawPayload: { key: 'val' },
      storeEventId: 'evt-111',
    };

    it('should skip creation if subscription already exists for storeTransactionId', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);

      // Act
      const result = await service.handleInitialPurchase(params);

      // Assert
      expect(prisma.userSubscription.findFirst).toHaveBeenCalledWith({
        where: {
          storePlatform: params.storePlatform,
          storeTransactionId: params.storeTransactionId,
        },
        include: { plan: true },
      });
      expect(prisma.userSubscription.create).not.toHaveBeenCalled();
      expect(result).toEqual(mockSubscription);
    });

    it('should create subscription, log event, grant credits, and emit audit log', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(null);
      prisma.userSubscription.create.mockResolvedValue(mockSubscription);

      // Act
      const result = await service.handleInitialPurchase(params);

      // Assert
      expect(prisma.userSubscription.create).toHaveBeenCalledWith({
        data: {
          userId: params.userId,
          planId: mockPlan.id,
          status: SubscriptionStatus.ACTIVE,
          storePlatform: params.storePlatform,
          storeTransactionId: params.storeTransactionId,
          storeProductId: params.storeProductId,
          currentPeriodStart: params.purchaseDate,
          currentPeriodEnd: params.expiresDate,
          expiresAt: params.expiresDate,
          autoRenewing: true,
          currencyCode: params.currencyCode,
          pricePaid: params.pricePaid,
          countryCode: params.countryCode,
        },
      });
      expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith({
        data: {
          subscriptionId: mockSubscription.id,
          eventType: SubscriptionEventType.INITIAL_PURCHASE,
          storePlatform: params.storePlatform,
          storeEventId: params.storeEventId,
          rawPayload: params.rawPayload,
        },
      });
      expect(creditsService.grantCredits).toHaveBeenCalledWith(
        {
          userId: params.userId,
          amount: mockPlan.creditsGranted,
          source: CreditSource.SUBSCRIPTION,
          referenceId: mockSubscription.id,
          // SUBSCRIPTION credits are permanent — no expiresAt.
        },
        prisma,
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_CREATED,
          resourceId: mockSubscription.id,
        }),
      );
      expect(result).toEqual(mockSubscription);
    });

    it('should handle concurrent P2002 on UserSubscription creation idempotently for same user', async () => {
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: '7.8.0' },
      );
      prisma.userSubscription.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(mockSubscription);
      prisma.userSubscription.create.mockRejectedValueOnce(p2002);

      const result = await service.handleInitialPurchase(params);

      expect(result).toEqual(mockSubscription);
    });
  });

  describe('handleRenewal', () => {
    const params = {
      storeTransactionId,
      storePlatform: StorePlatform.APPLE,
      newPeriodStart: new Date('2026-07-28T00:00:00Z'),
      newPeriodEnd: new Date('2026-08-28T00:00:00Z'),
      rawPayload: { val: 2 },
      storeEventId: 'evt-222',
    };

    it('should ignore if the event has already been processed', async () => {
      // Arrange
      prisma.subscriptionEvent.findFirst.mockResolvedValue({
        id: 'existing-evt',
      } as any);

      // Act
      const result = await service.handleRenewal(params);

      // Assert
      expect(result).toBeUndefined();
      expect(prisma.userSubscription.update).not.toHaveBeenCalled();
    });

    it('should update subscription, log renewal event, grant credits, and emit audit log', async () => {
      // Arrange
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        currentPeriodStart: params.newPeriodStart,
        currentPeriodEnd: params.newPeriodEnd,
        expiresAt: params.newPeriodEnd,
      });

      // Act
      const result = await service.handleRenewal(params);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: {
          currentPeriodStart: params.newPeriodStart,
          currentPeriodEnd: params.newPeriodEnd,
          expiresAt: params.newPeriodEnd,
          status: SubscriptionStatus.ACTIVE,
        },
        include: { plan: true },
      });
      expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith({
        data: {
          subscriptionId: mockSubscription.id,
          eventType: SubscriptionEventType.RENEWAL,
          storePlatform: params.storePlatform,
          storeEventId: params.storeEventId,
          rawPayload: params.rawPayload,
        },
      });
      expect(creditsService.grantCredits).toHaveBeenCalledWith(
        {
          userId: mockSubscription.userId,
          amount: mockPlan.creditsGranted,
          source: CreditSource.SUBSCRIPTION,
          referenceId: mockSubscription.id,
          // SUBSCRIPTION credits are permanent — no expiresAt.
        },
        prisma,
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_RENEWED,
          resourceId: mockSubscription.id,
        }),
      );
      expect(result).toBeDefined();
    });

    it('should return undefined idempotently if concurrent renewal hits P2002 on SubscriptionEvent', async () => {
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: '7.8.0' },
      );
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue(mockSubscription);
      prisma.subscriptionEvent.create.mockRejectedValueOnce(p2002);

      const result = await service.handleRenewal(params);

      expect(result).toBeUndefined();
      expect(creditsService.grantCredits).not.toHaveBeenCalled();
    });
  });

  describe('handleCancellation', () => {
    const params = {
      storeTransactionId,
      storePlatform: StorePlatform.APPLE,
      rawPayload: { cancel: true },
      storeEventId: 'evt-333',
    };

    it('should mark autoRenewing to false, set cancelledAt, and log cancellation event', async () => {
      // Arrange
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        autoRenewing: false,
        cancelledAt: new Date(),
      });

      // Act
      await service.handleCancellation(params);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: {
          autoRenewing: false,
          cancelledAt: expect.any(Date),
        },
      });
      expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith({
        data: {
          subscriptionId: mockSubscription.id,
          eventType: SubscriptionEventType.CANCELLATION,
          storePlatform: params.storePlatform,
          storeEventId: params.storeEventId,
          rawPayload: params.rawPayload,
        },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_CANCELLED,
          resourceId: mockSubscription.id,
        }),
      );
    });

    it('should return early when event is already processed', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue({
        id: 'evt-existing',
      } as any);

      const result = await service.handleCancellation(params);

      expect(result).toBeUndefined();
      expect(prisma.userSubscription.update).not.toHaveBeenCalled();
    });

    it('should log and rethrow when transaction encounters unexpected error', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockRejectedValue(new Error('Tx failure'));

      await expect(service.handleCancellation(params)).rejects.toThrow(
        'Tx failure',
      );
    });
  });

  describe('handleGracePeriod', () => {
    const params = {
      storeTransactionId,
      storePlatform: StorePlatform.APPLE,
      storeEventId: 'evt-444',
    };

    it('should update status to GRACE_PERIOD and log event', async () => {
      // Arrange
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        status: SubscriptionStatus.GRACE_PERIOD,
      });

      // Act
      await service.handleGracePeriod(params);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: { status: SubscriptionStatus.GRACE_PERIOD },
      });
      expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith({
        data: {
          subscriptionId: mockSubscription.id,
          eventType: SubscriptionEventType.GRACE_PERIOD_ENTERED,
          storePlatform: params.storePlatform,
          storeEventId: params.storeEventId,
          rawPayload: undefined,
        },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_GRACE_PERIOD_ENTERED,
          resourceId: mockSubscription.id,
        }),
      );
    });

    it('should return early when event is already processed', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue({
        id: 'evt-existing',
      } as any);

      const result = await service.handleGracePeriod(params);

      expect(result).toBeUndefined();
      expect(prisma.userSubscription.update).not.toHaveBeenCalled();
    });

    it('should log and rethrow when transaction encounters unexpected error', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockRejectedValue(
        new Error('Grace period Tx failure'),
      );

      await expect(service.handleGracePeriod(params)).rejects.toThrow(
        'Grace period Tx failure',
      );
    });
  });

  describe('handleBillingRecovery', () => {
    it('should update status to ACTIVE, extend end date, grant credits, and log event', async () => {
      // Arrange
      const params = {
        storeTransactionId,
        storePlatform: StorePlatform.APPLE,
        newPeriodEnd: new Date('2026-08-28T00:00:00Z'),
        storeEventId: 'evt-555',
      };
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: params.newPeriodEnd,
        expiresAt: params.newPeriodEnd,
      });

      // Act
      await service.handleBillingRecovery(params);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: {
          status: SubscriptionStatus.ACTIVE,
          currentPeriodEnd: params.newPeriodEnd,
          expiresAt: params.newPeriodEnd,
        },
        include: { plan: true },
      });
      expect(creditsService.grantCredits).toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_BILLING_RECOVERED,
          resourceId: mockSubscription.id,
        }),
      );
    });
  });

  describe('handleRevocation', () => {
    const params = {
      storeTransactionId,
      storePlatform: StorePlatform.APPLE,
      storeEventId: 'evt-666',
    };

    it('should set status to REVOKED, log event, and emit audit log', async () => {
      // Arrange
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        status: SubscriptionStatus.REVOKED,
      });

      // Act
      await service.handleRevocation(params);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: { status: SubscriptionStatus.REVOKED },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_REVOKED,
          resourceId: mockSubscription.id,
        }),
      );
    });

    it('should return early when event is already processed', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue({
        id: 'evt-existing',
      } as any);

      const result = await service.handleRevocation(params);

      expect(result).toBeUndefined();
      expect(prisma.userSubscription.update).not.toHaveBeenCalled();
    });

    it('should log and rethrow when transaction encounters unexpected error', async () => {
      prisma.subscriptionEvent.findFirst.mockResolvedValue(null);
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockRejectedValue(
        new Error('Revocation Tx failure'),
      );

      await expect(service.handleRevocation(params)).rejects.toThrow(
        'Revocation Tx failure',
      );
    });
  });

  describe('handleExpiry', () => {
    it('should update status to EXPIRED and log event', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);
      prisma.userSubscription.update.mockResolvedValue({
        ...mockSubscription,
        status: SubscriptionStatus.EXPIRED,
      });

      // Act
      await service.handleExpiry(storeTransactionId, StorePlatform.APPLE);

      // Assert
      expect(prisma.userSubscription.update).toHaveBeenCalledWith({
        where: { id: mockSubscription.id },
        data: { status: SubscriptionStatus.EXPIRED },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_EXPIRED,
        }),
      );
    });

    it('should skip expiry if subscription is already in terminal EXPIRED status', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue({
        ...mockSubscription,
        status: SubscriptionStatus.EXPIRED,
      });

      // Act
      await service.handleExpiry(storeTransactionId, StorePlatform.APPLE);

      // Assert
      expect(prisma.userSubscription.update).not.toHaveBeenCalled();
    });
  });

  describe('expireSubscriptions', () => {
    it('should do nothing if no subscriptions are past their expiration date', async () => {
      // Arrange
      prisma.userSubscription.findMany.mockResolvedValue([]);

      // Act
      const result = await service.expireSubscriptions();

      // Assert
      expect(result).toBe(0);
      expect(prisma.userSubscription.updateMany).not.toHaveBeenCalled();
    });

    it('should batch update status and batch log expiry events for expired subscriptions', async () => {
      // Arrange
      const expiredSub1 = { ...mockSubscription, id: 'expired-1' };
      const expiredSub2 = { ...mockSubscription, id: 'expired-2' };
      prisma.userSubscription.findMany.mockResolvedValue([
        expiredSub1,
        expiredSub2,
      ]);

      // Act
      const result = await service.expireSubscriptions();

      // Assert
      expect(result).toBe(2);
      expect(prisma.userSubscription.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['expired-1', 'expired-2'] } },
        data: { status: SubscriptionStatus.EXPIRED },
      });
      expect(prisma.subscriptionEvent.createMany).toHaveBeenCalledWith({
        data: [
          {
            subscriptionId: 'expired-1',
            eventType: SubscriptionEventType.EXPIRY,
            storePlatform: StorePlatform.APPLE,
          },
          {
            subscriptionId: 'expired-2',
            eventType: SubscriptionEventType.EXPIRY,
            storePlatform: StorePlatform.APPLE,
          },
        ],
      });
    });
  });

  describe('findSubscriptionByStoreTransaction', () => {
    it('should return subscription if found', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(mockSubscription);

      // Act
      const result =
        await service.findSubscriptionByStoreTransaction(storeTransactionId);

      // Assert
      expect(result).toEqual(mockSubscription);
    });

    it('should throw SubscriptionNotFoundException if not found', async () => {
      // Arrange
      prisma.userSubscription.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.findSubscriptionByStoreTransaction('unknown-tx'),
      ).rejects.toThrow(
        new SubscriptionNotFoundException(
          'Subscription with store transaction ID "unknown-tx" not found',
        ),
      );
    });
  });
});
