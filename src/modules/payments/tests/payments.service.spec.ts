import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  CreditSource,
  DisputeStatus,
  PaymentGateway,
  PaymentOrderStatus,
  Prisma,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { IpGeolocationService } from '@infrastructure/ip-geolocation';
import { CreditsService } from '@modules/credits/credits.service';
import { IdentitiesService } from '@modules/identities/identities.service';
import {
  SubscriptionPlanNotFoundException,
  SubscriptionPlanPriceNotFoundException,
} from '@modules/subscriptions/application/exceptions';
import { TransactionsService } from '@modules/transactions/transactions.service';

import {
  GatewayNotAvailableException,
  OrderNotFoundException,
} from '../application/exceptions';
import { PAYMENT_COMPLETED_EVENT, PaymentCompletedEvent } from '../events';
import { GatewayOrderStatus } from '../gateways/payment-gateway.interface';
import { CashfreeGateway } from '../gateways/cashfree/cashfree.gateway';
import { RazorpayGateway } from '../gateways/razorpay/razorpay.gateway';
import { StripeGateway } from '../gateways/stripe/stripe.gateway';
import { PaymentLifecycleService } from '../payment-lifecycle.service';
import { PaymentsService } from '../payments.service';

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: MockPrismaService;
  let creditsServiceMock: jest.Mocked<CreditsService>;
  let transactionsServiceMock: jest.Mocked<TransactionsService>;
  let ipGeolocationServiceMock: jest.Mocked<IpGeolocationService>;
  let identitiesServiceMock: jest.Mocked<
    Pick<IdentitiesService, 'getUserPhoneNumber'>
  >;
  let razorpayGatewayMock: jest.Mocked<RazorpayGateway>;
  let cashfreeGatewayMock: jest.Mocked<CashfreeGateway>;
  let stripeGatewayMock: jest.Mocked<StripeGateway>;
  let paymentLifecycleServiceMock: jest.Mocked<
    Pick<
      PaymentLifecycleService,
      | 'recordOrderEvent'
      | 'processRefund'
      | 'processDispute'
      | 'getOrderTimeline'
      | 'listDisputes'
    >
  >;
  let eventEmitterMock: { emit: jest.Mock };

  const userId = 'user_01J8VXYZ';
  const planId = 'plan_01J8VXYZ';
  const orderId = 'order_01J8VXYZ';

  beforeEach(async () => {
    prisma = createPrismaMock();

    creditsServiceMock = {
      grantCredits: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CreditsService>;

    transactionsServiceMock = {
      record: jest.fn().mockResolvedValue({ id: 'tx_01J8VXYZ' }),
    } as unknown as jest.Mocked<TransactionsService>;

    paymentLifecycleServiceMock = {
      recordOrderEvent: jest.fn().mockResolvedValue(undefined),
      processRefund: jest.fn().mockResolvedValue(undefined),
      processDispute: jest.fn().mockResolvedValue(undefined),
      getOrderTimeline: jest.fn(),
      listDisputes: jest.fn(),
    };

    ipGeolocationServiceMock = {
      getCountryCodeByIp: jest.fn().mockResolvedValue('IN'),
    } as unknown as jest.Mocked<IpGeolocationService>;

    identitiesServiceMock = {
      getUserPhoneNumber: jest.fn().mockResolvedValue('+919876543210'),
    };

    razorpayGatewayMock = {
      provider: PaymentGateway.RAZORPAY,
      createOrder: jest.fn().mockResolvedValue({
        gatewayOrderId: 'order_rzp_123',
        gatewayCreatedAt: DateUtil.now(),
        action: {
          type: 'sdk',
          keyId: 'rzp_test_123',
          gatewayOrderId: 'order_rzp_123',
        },
      }),
      fetchOrderStatus: jest
        .fn()
        .mockResolvedValue(GatewayOrderStatus.CAPTURED),
      verifySignature: jest.fn().mockReturnValue(true),
      fetchCapturedPaymentId: jest.fn().mockResolvedValue('pay_rzp_456'),
    } as unknown as jest.Mocked<RazorpayGateway>;

    cashfreeGatewayMock = {
      provider: PaymentGateway.CASHFREE,
      createOrder: jest.fn().mockResolvedValue({
        gatewayOrderId: 'order_cf_123',
        gatewayCreatedAt: DateUtil.now(),
        action: {
          type: 'sdk',
          keyId: 'cf_test_123',
          gatewayOrderId: 'order_cf_123',
          paymentSessionId: 'session_cf_123',
        },
      }),
      fetchOrderStatus: jest
        .fn()
        .mockResolvedValue(GatewayOrderStatus.CAPTURED),
      verifySignature: jest.fn().mockReturnValue(false),
      fetchCapturedPaymentId: jest.fn().mockResolvedValue('pay_cf_456'),
    } as unknown as jest.Mocked<CashfreeGateway>;

    stripeGatewayMock = {
      provider: PaymentGateway.STRIPE,
      createOrder: jest.fn().mockResolvedValue({
        gatewayOrderId: 'cs_test_123',
        gatewayCreatedAt: DateUtil.now(),
        action: {
          type: 'sdk',
          keyId: 'pk_test_123',
          gatewayOrderId: 'cs_test_123',
          clientSecret: 'cs_test_123_secret_abc',
        },
      }),
      fetchOrderSummary: jest.fn().mockResolvedValue({
        status: GatewayOrderStatus.CAPTURED,
        capturedPaymentId: 'pi_stripe_456',
      }),
      fetchOrderStatus: jest
        .fn()
        .mockResolvedValue(GatewayOrderStatus.CAPTURED),
      verifySignature: jest.fn().mockReturnValue(false),
      fetchCapturedPaymentId: jest.fn().mockResolvedValue('pi_stripe_456'),
    } as unknown as jest.Mocked<StripeGateway>;

    eventEmitterMock = {
      emit: jest.fn(),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        event: jest.fn(),
      }),
    };

    const configServiceMock = {
      get: jest
        .fn()
        .mockImplementation((key: string, defaultValue: unknown) => {
          if (key === 'CREDIT_EXPIRY_DAYS') return 90;
          if (key === 'NODE_ENV') return 'development';
          if (key === 'DEFAULT_COUNTRY_CODE') return 'US';
          return defaultValue;
        }),
    };

    const mockIdentityCryptoService = {
      decryptText: jest.fn().mockImplementation((val?: string | null) => {
        if (!val) return Promise.resolve(null);
        if (val.startsWith('enc:v1:')) {
          const parts = val.split(':');
          return Promise.resolve(parts[parts.length - 1]);
        }
        return Promise.resolve(val);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: CreditsService, useValue: creditsServiceMock },
        { provide: TransactionsService, useValue: transactionsServiceMock },
        {
          provide: IpGeolocationService,
          useValue: ipGeolocationServiceMock,
        },
        { provide: IdentitiesService, useValue: identitiesServiceMock },
        { provide: RazorpayGateway, useValue: razorpayGatewayMock },
        { provide: CashfreeGateway, useValue: cashfreeGatewayMock },
        { provide: StripeGateway, useValue: stripeGatewayMock },
        {
          provide: PaymentLifecycleService,
          useValue: paymentLifecycleServiceMock,
        },
        { provide: EventEmitter2, useValue: eventEmitterMock },
        { provide: LoggerService, useValue: loggerServiceMock },
        {
          provide: IdentityCryptoService,
          useValue: mockIdentityCryptoService,
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);

    // Mock $transaction to execute the callback directly
    (prisma.$transaction as jest.Mock).mockImplementation(async (callback) => {
      return callback(prisma);
    });
  });

  describe('createOrder', () => {
    it('should create an order successfully with user countryCode', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(499),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'John',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert
      expect(result).toEqual({
        orderId,
        provider: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PENDING,
        amount: 49900,
        currency: 'INR',
        action: expect.objectContaining({
          type: 'sdk',
          gatewayOrderId: 'order_rzp_123',
        }),
      });
      expect(razorpayGatewayMock.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 49900,
          currency: 'INR',
          userName: 'John',
          userContact: '+919876543210',
        }),
      );
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          planId,
          amount: 49900,
          currency: 'INR',
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          status: PaymentOrderStatus.PENDING,
          gatewayOrderId: 'order_rzp_123',
        }),
        select: { id: true },
      });
    });

    it('should create an order with active promotional discounted price and snapshot originalAmount and discountAmount', async () => {
      // Arrange
      const now = new Date();
      const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const future = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(399),
          discountedPrice: new Prisma.Decimal(299),
          discountStartsAt: past,
          discountEndsAt: future,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Jane',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert: Charged amount is 29900 paise (299 INR)
      expect(result.amount).toBe(29900);
      expect(razorpayGatewayMock.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 29900,
          currency: 'INR',
        }),
      );
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          planId,
          amount: 29900,
          originalAmount: 39900,
          discountAmount: 10000,
          currency: 'INR',
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          status: PaymentOrderStatus.PENDING,
        }),
        select: { id: true },
      });
    });

    it('should create order using Cashfree when priority route selects CASHFREE', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(499),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.CASHFREE,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'John',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert
      expect(cashfreeGatewayMock.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 49900,
          currency: 'INR',
          userId,
        }),
      );
      expect(result.provider).toBe(PaymentGateway.CASHFREE);
      expect(result.action.paymentSessionId).toBe('session_cf_123');
    });

    it('should override user contact when explicit contact is provided in DTO', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(499),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'John',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      await service.createOrder(userId, {
        planId,
        contact: '+919999988888',
      });

      // Assert
      expect(razorpayGatewayMock.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          userContact: '+919999988888',
        }),
      );
    });

    it('should fall back to undefined userContact when user has no verified phone and no override', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(499),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'John',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });
      identitiesServiceMock.getUserPhoneNumber.mockResolvedValue(null);

      // Act
      await service.createOrder(userId, { planId });

      // Assert
      expect(razorpayGatewayMock.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          userContact: undefined,
          userName: 'John',
        }),
      );
    });

    it('should use IP geolocation when user countryCode is absent', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: null,
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(499),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'INR',
          countryCode: 'IN',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'IN',
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue(null);
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      await service.createOrder(userId, { planId }, '1.2.3.4');

      // Assert
      expect(ipGeolocationServiceMock.getCountryCodeByIp).toHaveBeenCalledWith(
        '1.2.3.4',
      );
    });

    it('should throw PlanNotFoundException when plan is inactive or missing', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'IN',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue(null);

      // Act & Assert
      await expect(service.createOrder(userId, { planId })).rejects.toThrow(
        SubscriptionPlanNotFoundException,
      );
    });

    it('should throw SubscriptionPlanPriceNotFoundException when price is missing for country', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'US',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue(
        [],
      );
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([]);

      // Act & Assert
      await expect(service.createOrder(userId, { planId })).rejects.toThrow(
        SubscriptionPlanPriceNotFoundException,
      );
    });

    it('should fall back to US (USD) price and US gateway when user country has no price', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'FR',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      // Unified single findMany returns the default 'US' price because no 'FR' row exists
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'US',
          minAmount: null,
          maxAmount: null,
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Pierre',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert
      expect(result.amount).toBe(599);
      expect(result.currency).toBe('USD');
      expect(prisma.subscriptionPlanPrice.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.subscriptionPlanPrice.findMany).toHaveBeenCalledWith({
        where: { planId, countryCode: { in: ['FR', 'US'] } },
        orderBy: { createdAt: 'desc' },
        select: expect.any(Object),
      });
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          currency: 'USD',
          countryCode: 'US',
          amount: 599,
        }),
        select: { id: true },
      });
    });

    it('should fall back to US (USD) price and US gateway when country has a price but no enabled gateway route', async () => {
      // Arrange: Singapore has an SGD price, but no enabled SG route (only US route exists)
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'SG',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(8.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'SGD',
          countryCode: 'SG',
        },
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      // Only US route is returned (no SG route)
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'US',
          minAmount: null,
          maxAmount: null,
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Alice',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert: Never mixes SGD currency with US gateway — falls back cleanly to US/USD
      expect(result.provider).toBe(PaymentGateway.RAZORPAY);
      expect(result.currency).toBe('USD');
      expect(result.amount).toBe(599);
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            countryCode: { in: ['SG', 'US'] },
            enabled: true,
          },
        }),
      );
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          currency: 'USD',
          countryCode: 'US',
          amount: 599,
        }),
        select: { id: true },
      });
    });

    it('should fall back to US (USD) when regional price exists but the country gateway route is disabled', async () => {
      // Arrange: SG has an SGD price, but its SG route is disabled (enabled: true filter excludes it)
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'SG',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(8.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'SGD',
          countryCode: 'SG',
        },
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      // Only enabled US route returned (disabled SG route filtered out by enabled: true)
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'US',
          minAmount: null,
          maxAmount: null,
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Wei',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            countryCode: { in: ['SG', 'US'] },
            enabled: true,
          },
        }),
      );
      expect(result.currency).toBe('USD');
      expect(result.amount).toBe(599);
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          currency: 'USD',
          countryCode: 'US',
          amount: 599,
        }),
        select: { id: true },
      });
    });

    it('should fall back to US (USD) when local route min/max bounds exclude the local price amount', async () => {
      // Arrange: SG route exists with maxAmount: 500, but SG price is 899 cents
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'SG',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(8.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'SGD',
          countryCode: 'SG',
        },
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.CASHFREE,
          priority: 1,
          countryCode: 'SG',
          minAmount: 100,
          maxAmount: 500,
        },
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'US',
          minAmount: null,
          maxAmount: null,
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Alice',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(userId, { planId });

      // Assert
      expect(result.currency).toBe('USD');
      expect(result.amount).toBe(599);
      expect(result.provider).toBe(PaymentGateway.RAZORPAY);
    });

    it('should use local currency and gateway when both country price and enabled route exist', async () => {
      // Arrange: Singapore has both SGD price and enabled SG route
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: null,
      });
      ipGeolocationServiceMock.getCountryCodeByIp.mockResolvedValue('SG');
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(8.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'SGD',
          countryCode: 'SG',
        },
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'SG',
          minAmount: null,
          maxAmount: null,
        },
        {
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          countryCode: 'US',
          minAmount: null,
          maxAmount: null,
        },
      ]);
      (prisma.userProfile.findUnique as jest.Mock).mockResolvedValue({
        firstName: 'Wei',
      });
      (prisma.paymentOrder.create as jest.Mock).mockResolvedValue({
        id: orderId,
      });

      // Act
      const result = await service.createOrder(
        userId,
        { planId },
        '203.116.1.1',
      );

      // Assert
      expect(result.currency).toBe('SGD');
      expect(result.amount).toBe(899);
      expect(result.provider).toBe(PaymentGateway.RAZORPAY);
      expect(prisma.paymentOrder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          currency: 'SGD',
          countryCode: 'SG',
          amount: 899,
        }),
        select: { id: true },
      });
    });

    it('should throw GatewayNotAvailableException when no route is available', async () => {
      // Arrange
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        countryCode: 'US',
      });
      (prisma.subscriptionPlan.findFirst as jest.Mock).mockResolvedValue({
        id: planId,
        creditsGranted: 10,
        validityDays: 30,
      });
      (prisma.subscriptionPlanPrice.findMany as jest.Mock).mockResolvedValue([
        {
          originalPrice: new Prisma.Decimal(5.99),
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          currencyCode: 'USD',
          countryCode: 'US',
        },
      ]);
      (prisma.paymentGatewayRoute.findMany as jest.Mock).mockResolvedValue([]);

      // Act & Assert
      await expect(service.createOrder(userId, { planId })).rejects.toThrow(
        GatewayNotAvailableException,
      );
    });
  });

  describe('getOrderStatus', () => {
    it('should return order status and creditsGranted', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        status: PaymentOrderStatus.PAID,
        transaction: { creditsGranted: 10 },
      });

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
    });

    it('should throw OrderNotFoundException when order does not exist or user mismatch', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(null);

      // Act & Assert
      await expect(service.getOrderStatus(userId, orderId)).rejects.toThrow(
        OrderNotFoundException,
      );
    });

    it('should skip gateway polling for PENDING order within cooldown window', async () => {
      // Arrange
      const recentUpdatedAt = new Date(Date.now() - 5_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: recentUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PENDING,
        creditsGranted: null,
      });
      expect(cashfreeGatewayMock.fetchOrderStatus).not.toHaveBeenCalled();
      expect(prisma.paymentOrder.updateMany).not.toHaveBeenCalled();
    });

    it('should self-heal PENDING Cashfree order when gateway reports CAPTURED after cooldown', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: staleUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 1,
      });
      (prisma.paymentOrder.update as jest.Mock).mockResolvedValue({});
      cashfreeGatewayMock.fetchOrderStatus.mockResolvedValue(
        GatewayOrderStatus.CAPTURED,
      );
      cashfreeGatewayMock.fetchCapturedPaymentId.mockResolvedValue(
        'cf_pay_999',
      );

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(cashfreeGatewayMock.fetchOrderStatus).toHaveBeenCalledWith(
        'order_cf_123',
      );
      expect(cashfreeGatewayMock.fetchCapturedPaymentId).toHaveBeenCalledWith(
        'order_cf_123',
      );
      expect(creditsServiceMock.grantCredits).toHaveBeenCalledTimes(1);
      expect(creditsServiceMock.grantCredits.mock.calls[0][0]).toMatchObject({
        userId,
        amount: 10,
        source: CreditSource.PURCHASE,
      });
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_COMPLETED_EVENT,
        expect.any(PaymentCompletedEvent),
      );
    });

    it('should skip gateway polling when concurrent poll already claimed cooldown', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: staleUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 0,
      });

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PENDING,
        creditsGranted: null,
      });
      expect(cashfreeGatewayMock.fetchOrderStatus).not.toHaveBeenCalled();
    });

    it('should return latest PAID status if concurrent webhook settled order before claim', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock)
        .mockResolvedValueOnce({
          id: orderId,
          userId,
          planId,
          amount: 179900,
          currency: 'INR',
          countryCode: 'IN',
          gateway: PaymentGateway.CASHFREE,
          gatewayOrderId: 'order_cf_123',
          status: PaymentOrderStatus.PENDING,
          updatedAt: staleUpdatedAt,
          plan: { id: planId, creditsGranted: 10 },
          transaction: null,
        })
        .mockResolvedValueOnce({
          status: PaymentOrderStatus.PAID,
          transaction: { creditsGranted: 10 },
        });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 0,
      });

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(cashfreeGatewayMock.fetchOrderStatus).not.toHaveBeenCalled();
    });

    it('should NOT fulfill PENDING order when gateway only reports AUTHORIZED', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: staleUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 1,
      });
      razorpayGatewayMock.fetchOrderStatus.mockResolvedValue(
        GatewayOrderStatus.AUTHORIZED,
      );

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PENDING,
        creditsGranted: null,
      });
      expect(creditsServiceMock.grantCredits).not.toHaveBeenCalled();
    });

    it('should mark order FAILED when gateway reports FAILED during self-heal', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: staleUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 1,
      });
      cashfreeGatewayMock.fetchOrderStatus.mockResolvedValue(
        GatewayOrderStatus.FAILED,
      );

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.FAILED,
        creditsGranted: null,
      });
      expect(prisma.paymentOrder.updateMany).toHaveBeenCalledWith({
        where: { id: orderId, status: PaymentOrderStatus.PENDING },
        data: { status: PaymentOrderStatus.FAILED },
      });
    });

    it('should return PENDING gracefully if gateway polling throws during self-heal', async () => {
      // Arrange
      const staleUpdatedAt = new Date(Date.now() - 20_000);
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 179900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        updatedAt: staleUpdatedAt,
        plan: { id: planId, creditsGranted: 10 },
        transaction: null,
      });
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 1,
      });
      cashfreeGatewayMock.fetchOrderStatus.mockRejectedValue(
        new Error('Gateway timeout'),
      );

      // Act
      const result = await service.getOrderStatus(userId, orderId);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PENDING,
        creditsGranted: null,
      });
    });
  });

  describe('verifyPayment', () => {
    const verifyDto = {
      razorpay_order_id: 'order_rzp_123',
      razorpay_payment_id: 'pay_rzp_456',
      razorpay_signature: 'sig_valid_789',
    };

    it('should verify signature and fulfill order atomically', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_123',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
        transaction: null,
      });

      (prisma.paymentOrder.update as jest.Mock).mockResolvedValue({});

      // Act
      const result = await service.verifyPayment(userId, orderId, verifyDto);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(razorpayGatewayMock.verifySignature).toHaveBeenCalledWith({
        gatewayOrderId: verifyDto.razorpay_order_id,
        gatewayPaymentId: verifyDto.razorpay_payment_id,
        signature: verifyDto.razorpay_signature,
      });
      expect(transactionsServiceMock.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId,
          gateway: PaymentGateway.RAZORPAY,
          gatewayTransactionId: verifyDto.razorpay_payment_id,
          productId: planId,
          creditsGranted: 10,
          rawPayload: verifyDto,
        }),
        prisma,
      );
      expect(creditsServiceMock.grantCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          userId,
          amount: 10,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_01J8VXYZ',
        }),
        prisma,
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        PAYMENT_COMPLETED_EVENT,
        expect.any(PaymentCompletedEvent),
      );
    });

    it('should return existing creditsGranted if order already PAID (idempotent)', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        status: PaymentOrderStatus.PAID,
        transaction: { creditsGranted: 10 },
      });

      // Act
      const result = await service.verifyPayment(userId, orderId, verifyDto);

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(razorpayGatewayMock.verifySignature).not.toHaveBeenCalled();
      expect(creditsServiceMock.grantCredits).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException when signature is invalid', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_123',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
      });
      razorpayGatewayMock.verifySignature.mockReturnValue(false);

      // Act & Assert
      await expect(
        service.verifyPayment(userId, orderId, verifyDto),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException when razorpay_order_id does not match order.gatewayOrderId', async () => {
      // Arrange — prevents cheap-order signature substitution on an expensive order
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_expensive',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 500, validityDays: 30 },
      });

      // Act & Assert
      await expect(
        service.verifyPayment(userId, orderId, verifyDto),
      ).rejects.toThrow(UnauthorizedException);
      expect(razorpayGatewayMock.verifySignature).not.toHaveBeenCalled();
      expect(creditsServiceMock.grantCredits).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when verifying a FAILED or EXPIRED order', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        gateway: PaymentGateway.RAZORPAY,
        gatewayOrderId: 'order_rzp_123',
        status: PaymentOrderStatus.FAILED,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
      });

      // Act & Assert
      await expect(
        service.verifyPayment(userId, orderId, verifyDto),
      ).rejects.toThrow(BadRequestException);
      expect(razorpayGatewayMock.verifySignature).not.toHaveBeenCalled();
    });

    it('should verify Cashfree order on-demand via fetchOrderStatus and fulfill', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
        transaction: null,
      });

      cashfreeGatewayMock.fetchOrderStatus.mockResolvedValueOnce(
        GatewayOrderStatus.CAPTURED,
      );
      cashfreeGatewayMock.fetchCapturedPaymentId.mockResolvedValueOnce(
        'pay_cf_456',
      );
      (prisma.paymentOrder.update as jest.Mock).mockResolvedValue({});

      // Act
      const result = await service.verifyPayment(userId, orderId, {});

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(cashfreeGatewayMock.fetchOrderStatus).toHaveBeenCalledWith(
        'order_cf_123',
      );
      expect(transactionsServiceMock.record).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.CASHFREE,
          gatewayTransactionId: 'pay_cf_456',
        }),
        prisma,
      );
    });

    it('should verify Stripe order on-demand via fetchOrderStatus and fulfill', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 999,
        currency: 'USD',
        countryCode: 'US',
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_test_123',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
        transaction: null,
      });

      stripeGatewayMock.fetchOrderSummary.mockResolvedValueOnce({
        status: GatewayOrderStatus.CAPTURED,
        capturedPaymentId: 'pi_stripe_456',
      });
      (prisma.paymentOrder.update as jest.Mock).mockResolvedValue({});

      // Act
      const result = await service.verifyPayment(userId, orderId, {});

      // Assert
      expect(result).toEqual({
        status: PaymentOrderStatus.PAID,
        creditsGranted: 10,
      });
      expect(stripeGatewayMock.fetchOrderSummary).toHaveBeenCalledWith(
        'cs_test_123',
      );
      expect(stripeGatewayMock.fetchOrderStatus).not.toHaveBeenCalled();
      expect(stripeGatewayMock.fetchCapturedPaymentId).not.toHaveBeenCalled();
      expect(transactionsServiceMock.record).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.STRIPE,
          gatewayTransactionId: 'pi_stripe_456',
        }),
        prisma,
      );
    });

    it('should throw UnauthorizedException when Cashfree order is not captured', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: orderId,
        userId,
        planId,
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        gatewayOrderId: 'order_cf_123',
        status: PaymentOrderStatus.PENDING,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
        transaction: null,
      });

      cashfreeGatewayMock.fetchOrderStatus.mockResolvedValueOnce(
        GatewayOrderStatus.PENDING,
      );

      // Act & Assert
      await expect(service.verifyPayment(userId, orderId, {})).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw OrderNotFoundException when order does not exist', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.verifyPayment(userId, orderId, verifyDto),
      ).rejects.toThrow(OrderNotFoundException);
    });
  });

  describe('fulfil idempotency', () => {
    it('should handle P2002 error gracefully on concurrent redelivery', async () => {
      // Arrange
      const order = {
        id: orderId,
        userId,
        planId,
        plan: { id: planId, creditsGranted: 10, validityDays: 30 },
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
      };

      (prisma.$transaction as jest.Mock).mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '7.8.0',
        }),
      );

      (prisma.paymentOrder.findUnique as jest.Mock).mockResolvedValue({
        transaction: { creditsGranted: 10 },
      });

      // Act
      const creditsGranted = await service.fulfil({
        order,
        gatewayPaymentId: 'pay_123',
        gatewayOrderId: 'order_123',
        ctx: {},
      });

      // Assert
      expect(creditsGranted).toBe(10);
    });
  });

  describe('generateReceipt', () => {
    it('should generate a cryptographically secure receipt with timestamp and 16 hex characters', () => {
      const receipt = (service as any).generateReceipt();

      // Format: rcpt_<timestamp_ms>_<16_hex_chars>
      expect(receipt).toMatch(/^rcpt_\d{13}_[0-9a-f]{16}$/);

      // Must be <= 40 characters for Razorpay and <= 50 characters for Cashfree
      expect(receipt.length).toBeLessThanOrEqual(40);
      expect(receipt.length).toBe(35);
    });

    it('should generate unique receipts on successive calls without collision', () => {
      const receipts = new Set<string>();
      const count = 100;

      for (let i = 0; i < count; i++) {
        receipts.add((service as any).generateReceipt());
      }

      expect(receipts.size).toBe(count);
    });
  });

  describe('lifecycle delegation', () => {
    it('should delegate processRefund, processDispute, getOrderTimeline, and listDisputes to PaymentLifecycleService', async () => {
      await service.processRefund({
        gateway: PaymentGateway.STRIPE,
        gatewayRefundId: 're_1',
        amount: 500,
      });
      expect(paymentLifecycleServiceMock.processRefund).toHaveBeenCalledWith({
        gateway: PaymentGateway.STRIPE,
        gatewayRefundId: 're_1',
        amount: 500,
      });

      await service.processDispute({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_1',
        action: 'OPEN',
      });
      expect(paymentLifecycleServiceMock.processDispute).toHaveBeenCalledWith({
        gateway: PaymentGateway.STRIPE,
        gatewayDisputeId: 'dp_1',
        action: 'OPEN',
      });

      await service.getOrderTimeline(orderId);
      expect(paymentLifecycleServiceMock.getOrderTimeline).toHaveBeenCalledWith(
        orderId,
      );

      await service.listDisputes({ status: DisputeStatus.OPEN });
      expect(paymentLifecycleServiceMock.listDisputes).toHaveBeenCalledWith({
        status: DisputeStatus.OPEN,
      });
    });
  });
});
