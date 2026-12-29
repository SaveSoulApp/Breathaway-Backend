import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  StorePlatform,
  SubscriptionPlanStatus,
  SubscriptionPriceChangeType,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { IpGeolocationService } from '@infrastructure/ip-geolocation';
import { AUDIT_LOG_EVENT } from '@modules/audit/constants/audit.constants';
import { AuditActionType } from '@modules/audit/dto';

import {
  InvalidSubscriptionDatesException,
  SubscriptionPlanNotFoundException,
  SubscriptionPlanPriceNotFoundException,
} from '../application/exceptions';
import {
  CreatePlanPriceRequestDto,
  CreatePlanRequestDto,
  UpdatePlanRequestDto,
} from '../dto';
import { SubscriptionPlansService } from '../services/subscription-plans.service';

describe('SubscriptionPlansService', () => {
  let service: SubscriptionPlansService;
  let prisma: MockPrismaService;
  let eventEmitter: jest.Mocked<EventEmitter2>;
  let configService: jest.Mocked<ConfigService>;
  let ipGeolocationService: { getCountryCodeByIp: jest.Mock };
  let clsService: { get: jest.Mock };

  const mockLoggerService = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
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
    status: SubscriptionPlanStatus.ACTIVE,
    prices: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockPrice = {
    id: 'price-uuid-222',
    planId: 'plan-uuid-111',
    currencyCode: 'USD' as any,
    originalPrice: 9.99 as any,
    price: 9.99 as any,
    discountedPrice: null,
    discountStartsAt: null,
    discountEndsAt: null,
    countryCode: 'US',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const mockClsService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'clientIp') return 'mock-ip';
        return undefined;
      }),
    };

    const mockConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'DEFAULT_COUNTRY_CODE') return 'US';
        return undefined;
      }),
    };

    const mockIpGeolocationService = {
      getCountryCodeByIp: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionPlansService,
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: ClsService, useValue: mockClsService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: IpGeolocationService, useValue: mockIpGeolocationService },
      ],
    }).compile();

    service = module.get<SubscriptionPlansService>(SubscriptionPlansService);
    prisma = module.get(PrismaService);
    eventEmitter = module.get(EventEmitter2);
    configService = module.get(ConfigService);
    ipGeolocationService = module.get(IpGeolocationService);
    clsService = module.get(ClsService);

    prisma.$transaction.mockImplementation(async (callback: any) => {
      if (typeof callback === 'function') {
        return callback(prisma);
      }
      return Promise.all(callback);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('listAllPlans', () => {
    it('should list all subscription plans including prices sorted by sortOrder', async () => {
      // Arrange
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listAllPlans();

      // Assert
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });
  });

  describe('listActivePlans', () => {
    it('should prioritize User.countryCode as first source of truth when userId is authenticated and route is enabled', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue({ countryCode: 'CA' } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans(
        'user-123',
        '103.21.244.2',
        'US',
      );

      // Assert
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        select: { countryCode: true },
      });
      // IP lookup should be bypassed because User table has country
      expect(ipGeolocationService.getCountryCodeByIp).not.toHaveBeenCalled();
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: { countryCode: 'CA', enabled: true },
        select: { minAmount: true, maxAmount: true },
      });
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['CA', 'US'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should fall back to IP lookup when authenticated user has null countryCode in User table', async () => {
      // Arrange
      prisma.user.findUnique.mockResolvedValue({ countryCode: null } as any);
      ipGeolocationService.getCountryCodeByIp.mockResolvedValue('GB');
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans('user-123', '81.2.69.142');

      // Assert
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        select: { countryCode: true },
      });
      expect(ipGeolocationService.getCountryCodeByIp).toHaveBeenCalledWith(
        '81.2.69.142',
      );
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: { countryCode: 'GB', enabled: true },
        select: { minAmount: true, maxAmount: true },
      });
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['GB', 'US'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should resolve country from clientIp via ipGeolocationService when unauthenticated (no userId)', async () => {
      // Arrange
      ipGeolocationService.getCountryCodeByIp.mockResolvedValue('GB');
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans(null, '81.2.69.142');

      // Assert
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(ipGeolocationService.getCountryCodeByIp).toHaveBeenCalledWith(
        '81.2.69.142',
      );
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['GB', 'US'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should fall back to default country code ("US") when both userId and clientIp are omitted', async () => {
      // Arrange
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans();

      // Assert
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(ipGeolocationService.getCountryCodeByIp).not.toHaveBeenCalled();
      expect(configService.get).toHaveBeenCalledWith('DEFAULT_COUNTRY_CODE');
      expect(prisma.paymentGatewayRoute.findMany).not.toHaveBeenCalled();
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['US'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should fall back to default country code ("US") when ipGeolocationService returns null', async () => {
      // Arrange
      ipGeolocationService.getCountryCodeByIp.mockResolvedValue(null);
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans(null, '127.0.0.1');

      // Assert
      expect(ipGeolocationService.getCountryCodeByIp).toHaveBeenCalledWith(
        '127.0.0.1',
      );
      expect(configService.get).toHaveBeenCalledWith('DEFAULT_COUNTRY_CODE');
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['US'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should respect custom DEFAULT_COUNTRY_CODE from config when falling back', async () => {
      // Arrange
      configService.get.mockReturnValue('AE');
      prisma.subscriptionPlan.findMany.mockResolvedValue([mockPlan]);

      // Act
      const result = await service.listActivePlans();

      // Assert
      expect(prisma.subscriptionPlan.findMany).toHaveBeenCalledWith({
        where: { status: SubscriptionPlanStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            where: { countryCode: { in: ['AE'] } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      });
      expect(result).toEqual([mockPlan]);
    });

    it('should fall back to US (USD) pricing when resolved country has no enabled payment gateway route', async () => {
      // Arrange: Singapore IP detected, but no enabled SG route exists in PaymentGatewayRoute
      ipGeolocationService.getCountryCodeByIp.mockResolvedValue('SG');
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([]);
      const sgPrice = {
        id: 'p-sg',
        currencyCode: 'SGD',
        originalPrice: 8.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'SG',
      };
      const usPrice = {
        id: 'p-us',
        currencyCode: 'USD',
        originalPrice: 5.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'US',
      };
      prisma.subscriptionPlan.findMany.mockResolvedValue([
        { ...mockPlan, prices: [sgPrice, usPrice] },
      ] as any);

      // Act
      const result = await service.listActivePlans(null, '203.116.1.1');

      // Assert
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: { countryCode: 'SG', enabled: true },
        select: { minAmount: true, maxAmount: true },
      });
      expect(result[0].prices[0]).toMatchObject({
        id: 'p-us',
        currencyCode: 'USD',
        countryCode: 'US',
        effectivePrice: 5.99,
      });
    });

    it('should fall back to US (USD) pricing when regional price exists but the country route is disabled', async () => {
      // Arrange: SG price exists, but SG route is disabled (enabled: true query returns [])
      prisma.user.findUnique.mockResolvedValue({ countryCode: 'SG' } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([]);
      const sgPrice = {
        id: 'p-sg',
        currencyCode: 'SGD',
        originalPrice: 8.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'SG',
      };
      const usPrice = {
        id: 'p-us',
        currencyCode: 'USD',
        originalPrice: 5.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'US',
      };
      prisma.subscriptionPlan.findMany.mockResolvedValue([
        { ...mockPlan, prices: [sgPrice, usPrice] },
      ] as any);

      // Act
      const result = await service.listActivePlans('user-sg-1');

      // Assert: Disabled SG route is excluded by enabled: true, so US/USD is returned
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: { countryCode: 'SG', enabled: true },
        select: { minAmount: true, maxAmount: true },
      });
      expect(result[0].prices[0]).toMatchObject({
        id: 'p-us',
        currencyCode: 'USD',
        countryCode: 'US',
        effectivePrice: 5.99,
      });
    });

    it('should fall back to US (USD) for a plan tier whose amount falls outside enabled route min/max bounds', async () => {
      // Arrange: SG route only supports up to 500 cents (5.00 SGD)
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: 100, maxAmount: 500 } as any,
      ]);
      const sgCheap = {
        id: 'p-sg-1',
        currencyCode: 'SGD',
        originalPrice: 3.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'SG',
      };
      const usCheap = {
        id: 'p-us-1',
        currencyCode: 'USD',
        originalPrice: 2.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'US',
      };
      const sgExpensive = {
        id: 'p-sg-2',
        currencyCode: 'SGD',
        originalPrice: 8.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'SG',
      };
      const usExpensive = {
        id: 'p-us-2',
        currencyCode: 'USD',
        originalPrice: 5.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'US',
      };
      prisma.subscriptionPlan.findMany.mockResolvedValue([
        { ...mockPlan, id: 'plan-1', prices: [sgCheap, usCheap] },
        { ...mockPlan, id: 'plan-2', prices: [sgExpensive, usExpensive] },
      ] as any);

      // Act
      const result = await service.listActivePlans(null, undefined, 'SG');

      // Assert
      expect(result[0].prices[0]).toMatchObject({
        id: 'p-sg-1',
        countryCode: 'SG',
        effectivePrice: 3.99,
      });
      expect(result[1].prices[0]).toMatchObject({
        id: 'p-us-2',
        countryCode: 'US',
        effectivePrice: 5.99,
      });
    });

    it('should return detected country price when route is enabled and price exists, and fallback to US price when missing', async () => {
      // Arrange: SG route is enabled; plan-1 has SG + US prices, plan-2 only has US price
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      const sgPrice = {
        id: 'p-sg',
        currencyCode: 'SGD',
        originalPrice: 8.99,
        price: 8.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'SG',
      };
      const usPrice = {
        id: 'p-us',
        currencyCode: 'USD',
        originalPrice: 5.99,
        price: 5.99,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
        countryCode: 'US',
      };

      const planWithSgAndUs = {
        ...mockPlan,
        id: 'plan-1',
        prices: [sgPrice, usPrice],
      };
      const planWithOnlyUs = {
        ...mockPlan,
        id: 'plan-2',
        prices: [usPrice],
      };

      prisma.subscriptionPlan.findMany.mockResolvedValue([
        planWithSgAndUs,
        planWithOnlyUs,
      ] as any);

      // Act
      const result = await service.listActivePlans(null, undefined, 'SG');

      // Assert
      expect(result).toHaveLength(2);
      // plan-1 has SG price + enabled SG route -> returns SG price
      expect(result[0].prices[0]).toMatchObject({
        id: 'p-sg',
        effectivePrice: 8.99,
        countryCode: 'SG',
      });
      // plan-2 only has US price -> falls back to US default price
      expect(result[1].prices[0]).toMatchObject({
        id: 'p-us',
        effectivePrice: 5.99,
        countryCode: 'US',
      });
    });
  });

  describe('getPlanById', () => {
    it('should return a plan by ID if found', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);

      // Act
      const result = await service.getPlanById('plan-uuid-111');

      // Assert
      expect(prisma.subscriptionPlan.findUnique).toHaveBeenCalledWith({
        where: { id: 'plan-uuid-111' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(result).toEqual(mockPlan);
    });

    it('should throw Exception if plan is not found', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.getPlanById('non-existent')).rejects.toThrow(
        new SubscriptionPlanNotFoundException(
          'Subscription plan with ID "non-existent" not found',
        ),
      );
    });
  });

  describe('getPlanByStoreProductId', () => {
    it('should query appleProductId when store platform is APPLE', async () => {
      // Arrange
      prisma.subscriptionPlan.findFirst.mockResolvedValue(mockPlan);

      // Act
      const result = await service.getPlanByStoreProductId(
        StorePlatform.APPLE,
        'apple-prod-premium',
      );

      // Assert
      expect(prisma.subscriptionPlan.findFirst).toHaveBeenCalledWith({
        where: { appleProductId: 'apple-prod-premium' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(result).toEqual(mockPlan);
    });

    it('should query googleProductId when store platform is GOOGLE', async () => {
      // Arrange
      prisma.subscriptionPlan.findFirst.mockResolvedValue(mockPlan);

      // Act
      const result = await service.getPlanByStoreProductId(
        StorePlatform.GOOGLE,
        'google-prod-premium',
      );

      // Assert
      expect(prisma.subscriptionPlan.findFirst).toHaveBeenCalledWith({
        where: { googleProductId: 'google-prod-premium' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(result).toEqual(mockPlan);
    });

    it('should throw Exception if no plan matches product ID', async () => {
      // Arrange
      prisma.subscriptionPlan.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.getPlanByStoreProductId(StorePlatform.APPLE, 'unknown-prod'),
      ).rejects.toThrow(
        new SubscriptionPlanNotFoundException(
          'Subscription plan not found for APPLE product ID "unknown-prod"',
        ),
      );
    });
  });

  describe('createPlan', () => {
    it('should create subscription plan and emit audit log', async () => {
      // Arrange
      const dto: CreatePlanRequestDto = {
        name: 'New Plan',
        slug: 'new-plan',
        description: 'New Description',
        appleProductId: 'apple-new',
        googleProductId: 'google-new',
        creditsGranted: 50,
        validityDays: 30,
        trialDurationDays: 7,
        sortOrder: 2,
      };

      prisma.subscriptionPlan.create.mockResolvedValue({
        ...mockPlan,
        id: 'new-plan-id',
        name: dto.name,
        slug: dto.slug,
      });

      // Act
      const result = await service.createPlan(dto);

      // Assert
      expect(prisma.subscriptionPlan.create).toHaveBeenCalledWith({
        data: {
          name: dto.name,
          slug: dto.slug,
          description: dto.description,
          appleProductId: dto.appleProductId,
          googleProductId: dto.googleProductId,
          creditsGranted: dto.creditsGranted,
          validityDays: dto.validityDays,
          trialDurationDays: dto.trialDurationDays,
          sortOrder: dto.sortOrder,
        },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(result.id).toBe('new-plan-id');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_PLAN_CREATED,
          resourceId: 'new-plan-id',
          userId: 'system',
        }),
      );
    });
  });

  describe('updatePlan', () => {
    it('should update plan, lookup existing plan, and emit audit log', async () => {
      // Arrange
      const dto: UpdatePlanRequestDto = {
        name: 'Updated Plan Name',
        status: SubscriptionPlanStatus.INACTIVE,
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlan.update.mockResolvedValue({
        ...mockPlan,
        name: 'Updated Plan Name',
        status: SubscriptionPlanStatus.INACTIVE,
      });

      // Act
      const result = await service.updatePlan('plan-uuid-111', dto);

      // Assert
      expect(prisma.subscriptionPlan.findUnique).toHaveBeenCalledWith({
        where: { id: 'plan-uuid-111' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(prisma.subscriptionPlan.update).toHaveBeenCalledWith({
        where: { id: 'plan-uuid-111' },
        data: {
          name: 'Updated Plan Name',
          status: SubscriptionPlanStatus.INACTIVE,
        },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(result.name).toBe('Updated Plan Name');
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_PLAN_UPDATED,
          resourceId: 'plan-uuid-111',
          userId: 'system',
        }),
      );
    });

    it('should attribute audit log to admin when changedByUserId is passed', async () => {
      // Arrange
      const dto: UpdatePlanRequestDto = { name: 'VIP Plan' };
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlan.update.mockResolvedValue({
        ...mockPlan,
        name: 'VIP Plan',
      });

      // Act
      await service.updatePlan('plan-uuid-111', dto, 'admin@example.com');

      // Assert
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AUDIT_LOG_EVENT,
        expect.objectContaining({
          actionType: AuditActionType.SUBSCRIPTION_PLAN_UPDATED,
          userId: 'admin@example.com',
        }),
      );
    });
  });

  describe('addPlanPrice', () => {
    it('should verify the plan exists and insert a price entry', async () => {
      // Arrange
      const dto: CreatePlanPriceRequestDto = {
        currencyCode: 'EUR',
        originalPrice: 8.99,
        countryCode: 'FR',
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.create.mockResolvedValue({
        ...mockPrice,
        id: 'new-price-id',
        ...dto,
      } as any);

      // Act
      const result = await service.addPlanPrice('plan-uuid-111', dto);

      // Assert
      expect(prisma.subscriptionPlan.findUnique).toHaveBeenCalledWith({
        where: { id: 'plan-uuid-111' },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          trialDurationDays: true,
          sortOrder: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          prices: {
            select: {
              id: true,
              currencyCode: true,
              countryCode: true,
              originalPrice: true,
              discountedPrice: true,
              discountStartsAt: true,
              discountEndsAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });
      expect(prisma.subscriptionPlanPrice.create).toHaveBeenCalledWith({
        data: {
          planId: 'plan-uuid-111',
          currencyCode: dto.currencyCode,
          originalPrice: dto.originalPrice,
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
          countryCode: dto.countryCode,
        },
      });
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          planId: 'plan-uuid-111',
          countryCode: 'FR',
          originalPrice: 8.99,
          changedByUserId: 'system',
          changeType: SubscriptionPriceChangeType.INITIAL_PRICE,
        }),
      });
      expect(result.id).toBe('new-price-id');
    });

    it('should fall back to adminEmail from clsService when changedByUserId is not explicitly provided', async () => {
      // Arrange
      clsService.get.mockImplementation((key: string) =>
        key === 'adminEmail' ? 'admin@example.com' : undefined,
      );
      const dto: CreatePlanPriceRequestDto = {
        currencyCode: 'EUR',
        originalPrice: 8.99,
        countryCode: 'FR',
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.create.mockResolvedValue({
        ...mockPrice,
        id: 'new-price-id',
        ...dto,
      } as any);

      // Act
      await service.addPlanPrice('plan-uuid-111', dto);

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          changedByUserId: 'admin@example.com',
        }),
      });
    });
  });

  describe('removePlanPrice', () => {
    it('should find the price entry for plan and delete it while preserving history with PRICE_DELETED', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(mockPrice);

      // Act
      await service.removePlanPrice('plan-uuid-111', 'price-uuid-222');

      // Assert
      expect(prisma.subscriptionPlanPrice.findFirst).toHaveBeenCalledWith({
        where: { id: 'price-uuid-222', planId: 'plan-uuid-111' },
      });
      expect(
        prisma.subscriptionPlanPriceHistory.updateMany,
      ).toHaveBeenCalledWith({
        where: { priceId: 'price-uuid-222', effectiveTo: null },
        data: { effectiveTo: expect.any(Date) },
      });
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          priceId: null,
          planId: 'plan-uuid-111',
          changeType: SubscriptionPriceChangeType.PRICE_DELETED,
        }),
      });
      expect(prisma.subscriptionPlanPrice.delete).toHaveBeenCalledWith({
        where: { id: 'price-uuid-222' },
      });
    });

    it('should throw Exception if price entry is not associated with plan', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.removePlanPrice('plan-uuid-111', 'invalid-price-id'),
      ).rejects.toThrow(
        new SubscriptionPlanPriceNotFoundException(
          'Price entry "invalid-price-id" not found for plan "plan-uuid-111"',
        ),
      );
      expect(prisma.subscriptionPlanPrice.delete).not.toHaveBeenCalled();
    });

    it('should log error and rethrow when delete operation fails in removePlanPrice', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(mockPrice);
      const dbError = new Error('Database delete error');
      prisma.subscriptionPlanPrice.delete.mockRejectedValue(dbError);

      // Act & Assert
      await expect(
        service.removePlanPrice('plan-uuid-111', 'price-uuid-222'),
      ).rejects.toThrow(dbError);
    });
  });

  describe('getPlanByProductId', () => {
    it('should return matching plan when found by product ID', async () => {
      // Arrange
      const expectedPlan = {
        id: 'plan-uuid-111',
        name: 'Premium Plan',
        slug: 'premium',
        appleProductId: 'apple-prod-premium',
        googleProductId: 'google-prod-premium',
        creditsGranted: 100,
        validityDays: 30,
        status: SubscriptionPlanStatus.ACTIVE,
      };
      prisma.subscriptionPlan.findFirst.mockResolvedValue(expectedPlan as any);

      // Act
      const result = await service.getPlanByProductId('apple-prod-premium');

      // Assert
      expect(prisma.subscriptionPlan.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [
            { appleProductId: 'apple-prod-premium' },
            { googleProductId: 'apple-prod-premium' },
          ],
        },
        select: {
          id: true,
          name: true,
          slug: true,
          appleProductId: true,
          googleProductId: true,
          creditsGranted: true,
          validityDays: true,
          status: true,
        },
      });
      expect(result).toEqual(expectedPlan);
    });

    it('should throw SubscriptionPlanNotFoundException when no plan matches product ID', async () => {
      // Arrange
      prisma.subscriptionPlan.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.getPlanByProductId('unknown-prod')).rejects.toThrow(
        new SubscriptionPlanNotFoundException(
          'Subscription plan not found for product ID "unknown-prod"',
        ),
      );
    });
  });

  describe('database error logging and rethrow (mutating methods)', () => {
    it('should log error and rethrow when createPlan fails', async () => {
      // Arrange
      const dto: CreatePlanRequestDto = {
        name: 'New Plan',
        slug: 'new-plan',
        creditsGranted: 50,
        validityDays: 30,
      };
      const dbError = new Error('Prisma plan create error');
      prisma.subscriptionPlan.create.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.createPlan(dto)).rejects.toThrow(dbError);
    });

    it('should log error and rethrow when updatePlan fails', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      const dto: UpdatePlanRequestDto = { name: 'Updated Plan' };
      const dbError = new Error('Prisma plan update error');
      prisma.subscriptionPlan.update.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.updatePlan(mockPlan.id, dto)).rejects.toThrow(
        dbError,
      );
    });

    it('should log error and rethrow when addPlanPrice fails', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      const dto: CreatePlanPriceRequestDto = {
        currencyCode: 'USD' as any,
        originalPrice: 9.99,
        countryCode: 'US',
      };
      const dbError = new Error('Prisma price create error');
      prisma.subscriptionPlanPrice.create.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.addPlanPrice(mockPlan.id, dto)).rejects.toThrow(
        dbError,
      );
    });
  });

  describe('promotions and price calculation', () => {
    it('should calculate active promotional discount correctly with percentage and savings', async () => {
      // Arrange
      const now = new Date();
      const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const future = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      const promoPrice = {
        id: 'promo-p1',
        currencyCode: 'INR',
        countryCode: 'IN',
        originalPrice: 399,
        discountedPrice: 299,
        discountStartsAt: past,
        discountEndsAt: future,
      };

      const planWithPromo = {
        ...mockPlan,
        id: 'plan-promo',
        prices: [promoPrice],
      };

      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      prisma.subscriptionPlan.findMany.mockResolvedValue([
        planWithPromo,
      ] as any);

      // Act
      const result = await service.listActivePlans(null, undefined, 'IN');

      // Assert
      expect(result).toHaveLength(1);
      const priceResult = result[0].prices[0];
      expect(priceResult.isDiscountActive).toBe(true);
      expect(priceResult.originalPrice).toBe(399);
      expect(priceResult.effectivePrice).toBe(299);
      expect(priceResult.discountPercentage).toBe(25);
      expect(priceResult.savingsAmount).toBe(100);
    });

    it('should fall back to originalPrice when promotional discount has expired', async () => {
      // Arrange
      const pastStart = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const pastEnd = new Date(Date.now() - 24 * 60 * 60 * 1000);

      const expiredPromoPrice = {
        id: 'promo-expired',
        currencyCode: 'INR',
        countryCode: 'IN',
        originalPrice: 399,
        discountedPrice: 299,
        discountStartsAt: pastStart,
        discountEndsAt: pastEnd,
      };

      const planWithExpired = {
        ...mockPlan,
        prices: [expiredPromoPrice],
      };

      prisma.paymentGatewayRoute.findMany.mockResolvedValue([
        { minAmount: null, maxAmount: null } as any,
      ]);
      prisma.subscriptionPlan.findMany.mockResolvedValue([
        planWithExpired,
      ] as any);

      // Act
      const result = await service.listActivePlans(null, undefined, 'IN');

      // Assert
      const priceResult = result[0].prices[0];
      expect(priceResult.isDiscountActive).toBe(false);
      expect(priceResult.originalPrice).toBe(399);
      expect(priceResult.effectivePrice).toBe(399);
      expect(priceResult.discountPercentage).toBeUndefined();
    });
  });

  describe('updatePlanPrice', () => {
    it('should update base price from 399 to 499, close old history row, and open new history row with BASE_PRICE_INCREASE', async () => {
      // Arrange
      const existingPrice = {
        id: 'price-123',
        planId: mockPlan.id,
        countryCode: 'IN',
        currencyCode: 'INR',
        originalPrice: 399,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(
        existingPrice as any,
      );
      prisma.subscriptionPlanPrice.update.mockResolvedValue({
        ...existingPrice,
        originalPrice: 499,
      } as any);

      // Act
      const result = await service.updatePlanPrice(
        mockPlan.id,
        'price-123',
        {
          originalPrice: 499,
          reason: 'Annual base price hike',
        },
        'admin-user-1',
      );

      // Assert
      expect(
        prisma.subscriptionPlanPriceHistory.updateMany,
      ).toHaveBeenCalledWith({
        where: { priceId: 'price-123', effectiveTo: null },
        data: { effectiveTo: expect.any(Date) },
      });
      expect(prisma.subscriptionPlanPrice.update).toHaveBeenCalledWith({
        where: { id: 'price-123' },
        data: {
          originalPrice: 499,
          discountedPrice: null,
          discountStartsAt: null,
          discountEndsAt: null,
        },
      });
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          priceId: 'price-123',
          planId: mockPlan.id,
          originalPrice: 499,
          changeType: 'BASE_PRICE_INCREASE',
          changedByUserId: 'admin-user-1',
          changeReason: 'Annual base price hike',
          effectiveTo: null,
        }),
      });
      expect(result.effectivePrice).toBe(499);
    });

    it('should schedule promotional discount window with PROMO_SCHEDULED changeType', async () => {
      // Arrange
      const existingPrice = {
        id: 'price-123',
        planId: mockPlan.id,
        countryCode: 'IN',
        currencyCode: 'INR',
        originalPrice: 399,
        discountedPrice: null,
        discountStartsAt: null,
        discountEndsAt: null,
      };

      const startsAt = new Date('2026-11-01T00:00:00Z');
      const endsAt = new Date('2026-11-07T23:59:59Z');

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(
        existingPrice as any,
      );
      prisma.subscriptionPlanPrice.update.mockResolvedValue({
        ...existingPrice,
        discountedPrice: 299,
        discountStartsAt: startsAt,
        discountEndsAt: endsAt,
      } as any);

      // Act
      const result = await service.updatePlanPrice(
        mockPlan.id,
        'price-123',
        {
          discountedPrice: 299,
          discountStartsAt: startsAt.toISOString(),
          discountEndsAt: endsAt.toISOString(),
          reason: 'Diwali promo sale',
        },
        'admin-user-1',
      );

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          changeType: 'PROMO_SCHEDULED',
          discountedPrice: 299,
          changeReason: 'Diwali promo sale',
        }),
      });
      expect(result.discountedPrice).toBe(299);
    });

    it('should set changeType to PROMO_UPDATED when only promotional dates are modified', async () => {
      // Arrange
      const existingPrice = {
        id: 'price-123',
        planId: mockPlan.id,
        countryCode: 'IN',
        currencyCode: 'INR',
        originalPrice: 399,
        discountedPrice: 299,
        discountStartsAt: new Date('2026-04-01T00:00:00Z'),
        discountEndsAt: new Date('2026-04-10T00:00:00Z'),
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(
        existingPrice as any,
      );
      prisma.subscriptionPlanPrice.update.mockResolvedValue({
        ...existingPrice,
        discountEndsAt: new Date('2026-04-15T00:00:00Z'),
      } as any);

      // Act
      await service.updatePlanPrice(mockPlan.id, 'price-123', {
        discountEndsAt: '2026-04-15T00:00:00Z',
        reason: 'Extending sale window',
      });

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          changeType: SubscriptionPriceChangeType.PROMO_UPDATED,
          changeReason: 'Extending sale window',
        }),
      });
    });

    it('should throw InvalidPlanPriceException when discountedPrice >= originalPrice', async () => {
      // Arrange
      const existingPrice = {
        id: 'price-123',
        planId: mockPlan.id,
        countryCode: 'IN',
        currencyCode: 'INR',
        originalPrice: 399,
      };

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPrice.findFirst.mockResolvedValue(
        existingPrice as any,
      );

      // Act & Assert
      await expect(
        service.updatePlanPrice(mockPlan.id, 'price-123', {
          discountedPrice: 400,
          discountStartsAt: new Date().toISOString(),
          discountEndsAt: new Date(Date.now() + 10000).toISOString(),
        }),
      ).rejects.toThrow();
    });
  });

  describe('getPriceHistory', () => {
    it('should query price history within a date range', async () => {
      // Arrange
      const mockHistoryRows = [
        {
          id: 'hist-1',
          priceId: 'price-1',
          planId: mockPlan.id,
          countryCode: 'IN',
          currencyCode: 'INR',
          originalPrice: 399,
          discountedPrice: null,
          effectiveFrom: new Date('2026-01-01T00:00:00Z'),
          effectiveTo: new Date('2026-03-01T00:00:00Z'),
          changeType: SubscriptionPriceChangeType.INITIAL_PRICE,
          changedByUserId: 'system',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: 'hist-2',
          priceId: 'price-1',
          planId: mockPlan.id,
          countryCode: 'IN',
          currencyCode: 'INR',
          originalPrice: 499,
          discountedPrice: null,
          effectiveFrom: new Date('2026-03-01T00:00:00Z'),
          effectiveTo: null,
          changeType: SubscriptionPriceChangeType.BASE_PRICE_INCREASE,
          changedByUserId: 'admin-1',
          createdAt: new Date('2026-03-01T00:00:00Z'),
        },
      ];

      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPriceHistory.count.mockResolvedValue(2);
      prisma.subscriptionPlanPriceHistory.findMany.mockResolvedValue(
        mockHistoryRows as any,
      );

      // Act
      const result = await service.getPriceHistory(mockPlan.id, {
        countryCode: 'IN',
        startDate: '2026-01-01T00:00:00Z',
        endDate: '2026-04-30T23:59:59Z',
      });

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          planId: mockPlan.id,
          countryCode: 'IN',
        }),
      });
      expect(prisma.subscriptionPlanPriceHistory.findMany).toHaveBeenCalledWith(
        {
          where: expect.objectContaining({
            planId: mockPlan.id,
            countryCode: 'IN',
          }),
          orderBy: { effectiveFrom: 'desc' },
          skip: 0,
          take: 100,
        },
      );
      expect(result.data).toHaveLength(2);
      expect(result.data[0].originalPrice).toBe(399);
      expect(result.data[1].originalPrice).toBe(499);
      expect(result.meta).toEqual({
        page: 1,
        limit: 100,
        total: 2,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });
    });

    it('should respect custom page, limit, and sortOrder parameters for pagination', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPriceHistory.count.mockResolvedValue(100);
      prisma.subscriptionPlanPriceHistory.findMany.mockResolvedValue([]);

      // Act
      const result = await service.getPriceHistory(mockPlan.id, {
        page: 3,
        limit: 25,
        sortOrder: 'asc',
      });

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { effectiveFrom: 'asc' },
          skip: 50,
          take: 25,
        }),
      );
      expect(result.meta).toEqual({
        page: 3,
        limit: 25,
        total: 100,
        totalPages: 4,
        hasNext: true,
        hasPrev: true,
      });
    });

    it('should defensively clamp limit to 100 when passed a larger value', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);
      prisma.subscriptionPlanPriceHistory.count.mockResolvedValue(200);
      prisma.subscriptionPlanPriceHistory.findMany.mockResolvedValue([]);

      // Act
      const result = await service.getPriceHistory(mockPlan.id, {
        limit: 10000,
      });

      // Assert
      expect(prisma.subscriptionPlanPriceHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 100,
        }),
      );
      expect(result.meta.limit).toBe(100);
    });

    it('should throw InvalidSubscriptionDatesException when startDate is after endDate', async () => {
      // Arrange
      prisma.subscriptionPlan.findUnique.mockResolvedValue(mockPlan);

      // Act & Assert
      await expect(
        service.getPriceHistory(mockPlan.id, {
          startDate: '2026-05-01T00:00:00Z',
          endDate: '2026-01-01T00:00:00Z',
        }),
      ).rejects.toThrow(
        new InvalidSubscriptionDatesException(
          'startDate must be on or before endDate',
        ),
      );
      expect(
        prisma.subscriptionPlanPriceHistory.findMany,
      ).not.toHaveBeenCalled();
    });
  });
});
