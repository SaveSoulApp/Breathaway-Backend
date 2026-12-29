import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentGateway } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';

import {
  CannotDeleteOnlyGatewayException,
  CannotDisableOnlyGatewayException,
  DuplicatePriorityException,
  InvalidAmountRangeException,
  InvalidPriorityStepException,
  InvalidReorderPayloadException,
  RouteAlreadyExistsException,
  RouteNotFoundException,
} from '../application/exceptions';
import { PaymentRoutesService } from '../payment-routes.service';

describe('PaymentRoutesService', () => {
  let service: PaymentRoutesService;
  let prisma: MockPrismaService;

  const mockRoute = {
    id: 'route_01J8VXYZ111',
    countryCode: 'IN',
    gateway: PaymentGateway.RAZORPAY,
    priority: 1,
    enabled: true,
    minAmount: null,
    maxAmount: null,
    createdAt: new Date('2026-09-27T00:00:00Z'),
    updatedAt: new Date('2026-09-27T00:00:00Z'),
  };

  const mockLogger = {
    forContext: jest.fn().mockReturnValue({
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      event: jest.fn(),
    }),
  };

  beforeEach(async () => {
    prisma = createPrismaMock();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentRoutesService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoggerService, useValue: mockLogger },
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get<PaymentRoutesService>(PaymentRoutesService);

    (prisma.$transaction as jest.Mock).mockImplementation(async (callback) => {
      if (typeof callback === 'function') {
        return callback(prisma);
      }
      return Promise.all(callback);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createRoute', () => {
    it('should create a route at step 1 if no routes exist for that country', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ priority: 1 }] as any);
      prisma.paymentGatewayRoute.create.mockResolvedValue(mockRoute);

      // Act
      const result = await service.createRoute({
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
      });

      // Assert
      expect(result).toEqual(mockRoute);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const lockCallArgs = (prisma.$executeRaw as jest.Mock).mock.calls[0];
      expect(lockCallArgs.slice(1)).toEqual([0x50475254, 0x494e]);
      expect(prisma.paymentGatewayRoute.create).toHaveBeenCalledWith({
        data: {
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
          enabled: true,
          minAmount: null,
          maxAmount: null,
        },
      });
    });

    it('should throw CannotDisableOnlyGatewayException when creating first route for a country as disabled', async () => {
      // Arrange: 0 existing routes, creating as disabled
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([]);

      // Act & Assert
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          enabled: false,
        }),
      ).rejects.toThrow(CannotDisableOnlyGatewayException);
    });

    it('should shift existing routes when inserting at an existing priority step', async () => {
      // Arrange: 2 routes already exist; inserting RAZORPAY at Step 1
      const cashfreeRoute = {
        ...mockRoute,
        id: 'route_cf_1',
        gateway: PaymentGateway.CASHFREE,
        priority: 1,
      };
      const otherRoute = {
        ...mockRoute,
        id: 'route_other_2',
        gateway: 'OTHER_GW' as PaymentGateway,
        priority: 2,
      };
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([cashfreeRoute, otherRoute])
        .mockResolvedValueOnce([
          { priority: 1 },
          { priority: 2 },
          { priority: 3 },
        ] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue(cashfreeRoute);
      prisma.paymentGatewayRoute.create.mockResolvedValue({
        ...mockRoute,
        priority: 1,
      });

      // Act
      const result = await service.createRoute({
        countryCode: 'in',
        gateway: PaymentGateway.RAZORPAY,
        priority: 1,
      });

      // Assert
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'route_cf_1' },
        data: { priority: 2 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'route_other_2' },
        data: { priority: 3 },
      });
      expect(result.priority).toBe(1);
    });

    it('should heal an orphaned non-contiguous route (priority 2) when creating a new route without priority', async () => {
      // Arrange: IN only has CASHFREE stuck at priority 2 (e.g. after out-of-band delete of priority 1)
      const orphanedCashfree = {
        ...mockRoute,
        id: 'route_cf_orphan',
        gateway: PaymentGateway.CASHFREE,
        priority: 2,
      };
      const createdRazorpay = {
        ...mockRoute,
        id: 'route_rzp_new',
        gateway: PaymentGateway.RAZORPAY,
        priority: 2,
      };
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([orphanedCashfree])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...orphanedCashfree,
        priority: 1,
      });
      prisma.paymentGatewayRoute.create.mockResolvedValue(createdRazorpay);

      // Act
      const result = await service.createRoute({
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
      });

      // Assert: existing orphaned route heals from 2 -> 1, new route gets step 2
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: 'route_cf_orphan' },
        data: { priority: 1 },
      });
      expect(prisma.paymentGatewayRoute.create).toHaveBeenCalledWith({
        data: {
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          priority: 2,
          enabled: true,
          minAmount: null,
          maxAmount: null,
        },
      });
      expect(result).toEqual(createdRazorpay);
    });

    it('should keep an orphaned priority-2 route at step 2 when creating a new route at priority 1', async () => {
      // Arrange: IN only has CASHFREE stuck at priority 2; inserting RAZORPAY at step 1
      const orphanedCashfree = {
        ...mockRoute,
        id: 'route_cf_orphan',
        gateway: PaymentGateway.CASHFREE,
        priority: 2,
      };
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([orphanedCashfree])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any);
      prisma.paymentGatewayRoute.create.mockResolvedValue(mockRoute);

      // Act
      const result = await service.createRoute({
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        priority: 1,
      });

      // Assert: no redundant update on CASHFREE since it is already at step 2
      expect(prisma.paymentGatewayRoute.update).not.toHaveBeenCalled();
      expect(result.priority).toBe(1);
    });

    it('should throw RouteAlreadyExistsException if route exists for country and gateway', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([mockRoute]);

      // Act & Assert
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
        }),
      ).rejects.toThrow(RouteAlreadyExistsException);
    });

    it('should throw InvalidPriorityStepException if requested step is an arbitrary number (e.g. 900)', async () => {
      // Arrange: 2 existing routes; valid steps are 1..3
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([
        {
          ...mockRoute,
          id: 'r1',
          gateway: PaymentGateway.RAZORPAY,
          priority: 1,
        },
        {
          ...mockRoute,
          id: 'r2',
          gateway: 'OTHER' as PaymentGateway,
          priority: 2,
        },
      ]);

      // Act & Assert
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.CASHFREE,
          priority: 900,
        }),
      ).rejects.toThrow(InvalidPriorityStepException);
    });

    it('should throw InvalidAmountRangeException if minAmount >= maxAmount (min has to be strictly less than max)', async () => {
      // Arrange & Act & Assert (min > max)
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          minAmount: 5000,
          maxAmount: 1000,
        }),
      ).rejects.toThrow(InvalidAmountRangeException);

      // Arrange & Act & Assert (min === max)
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          minAmount: 1000,
          maxAmount: 1000,
        }),
      ).rejects.toThrow(InvalidAmountRangeException);
    });

    it('should throw DuplicatePriorityException if duplicate priority step is detected', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([mockRoute])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 1 }] as any);
      prisma.paymentGatewayRoute.create.mockResolvedValue(mockRoute);

      // Act & Assert
      await expect(
        service.createRoute({
          countryCode: 'IN',
          gateway: PaymentGateway.CASHFREE,
        }),
      ).rejects.toThrow(DuplicatePriorityException);
    });
  });

  describe('listRoutes', () => {
    it('should list all routes sorted by countryCode ASC, priority ASC', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([mockRoute]);

      // Act
      const result = await service.listRoutes({});

      // Assert
      expect(result).toEqual([mockRoute]);
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: {},
        orderBy: [{ countryCode: 'asc' }, { priority: 'asc' }],
      });
    });

    it('should apply countryCode and enabled filters', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([mockRoute]);

      // Act
      await service.listRoutes({ countryCode: 'IN', enabled: true });

      // Assert
      expect(prisma.paymentGatewayRoute.findMany).toHaveBeenCalledWith({
        where: { countryCode: 'IN', enabled: true },
        orderBy: [{ countryCode: 'asc' }, { priority: 'asc' }],
      });
    });
  });

  describe('getRouteById', () => {
    it('should return route by ID when found', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findUnique.mockResolvedValue(mockRoute);

      // Act
      const result = await service.getRouteById('route_01J8VXYZ111');

      // Assert
      expect(result).toEqual(mockRoute);
    });

    it('should throw RouteNotFoundException when route does not exist', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findUnique.mockResolvedValue(null);

      // Act & Assert
      await expect(service.getRouteById('non_existent_id')).rejects.toThrow(
        RouteNotFoundException,
      );
    });
  });

  describe('updateRoute', () => {
    it('should update enabled and amount limits when priority is unchanged', async () => {
      // Arrange: 2 enabled routes exist
      const secondRoute = {
        ...mockRoute,
        id: 'route_cf_2',
        gateway: PaymentGateway.CASHFREE,
        priority: 2,
      };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: mockRoute.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([
        mockRoute,
        secondRoute,
      ]);
      const updatedMock = { ...mockRoute, enabled: false, minAmount: 500 };
      prisma.paymentGatewayRoute.update.mockResolvedValue(updatedMock);

      // Act
      const result = await service.updateRoute(mockRoute.id, {
        enabled: false,
        minAmount: 500,
      });

      // Assert
      expect(result).toEqual(updatedMock);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: mockRoute.id },
        data: { enabled: false, minAmount: 500 },
      });
    });

    it('should throw CannotDisableOnlyGatewayException when attempting to disable the only enabled gateway for a country', async () => {
      // Arrange: only 1 enabled route exists
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: mockRoute.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([mockRoute]);

      // Act & Assert
      await expect(
        service.updateRoute(mockRoute.id, {
          enabled: false,
        }),
      ).rejects.toThrow(CannotDisableOnlyGatewayException);
    });

    it('should allow updating fields without throwing CannotDisableOnlyGatewayException when route is already disabled', async () => {
      // Arrange: route is already disabled
      const disabledRoute = { ...mockRoute, enabled: false };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: disabledRoute.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([
        disabledRoute,
      ]);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...disabledRoute,
        minAmount: 500,
      });

      // Act
      const result = await service.updateRoute(disabledRoute.id, {
        minAmount: 500,
      });

      // Assert
      expect(result.minAmount).toBe(500);
    });

    it('should throw InvalidPriorityStepException if updated priority is out of bounds (e.g. 1000)', async () => {
      // Arrange: 3 routes exist; priority 1000 is invalid
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: mockRoute.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([
        mockRoute,
        { ...mockRoute, id: 'r2', priority: 2 },
        { ...mockRoute, id: 'r3', priority: 3 },
      ]);

      // Act & Assert
      await expect(
        service.updateRoute(mockRoute.id, { priority: 1000 }),
      ).rejects.toThrow(InvalidPriorityStepException);
    });

    it('should promote route (e.g. from Step 3 to Step 1) and shift intermediate routes down', async () => {
      // Arrange
      const routeAtStep1 = { ...mockRoute, id: 'r1', priority: 1 };
      const routeAtStep2 = { ...mockRoute, id: 'r2', priority: 2 };
      const routeAtStep3 = { ...mockRoute, id: 'r3', priority: 3 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: routeAtStep3.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([routeAtStep1, routeAtStep2, routeAtStep3])
        .mockResolvedValueOnce([
          { priority: 1 },
          { priority: 2 },
          { priority: 3 },
        ] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...routeAtStep3,
        priority: 1,
      });

      // Act
      const result = await service.updateRoute(routeAtStep3.id, {
        priority: 1,
      });

      // Assert: r1 -> 2, r2 -> 3, r3 -> 1
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'r1' },
        data: { priority: 2 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'r2' },
        data: { priority: 3 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(3, {
        where: { id: 'r3' },
        data: { priority: 1 },
      });
      expect(result.priority).toBe(1);
    });

    it('should demote route (e.g. from Step 1 to Step 3) and shift intermediate routes up', async () => {
      // Arrange
      const routeAtStep1 = { ...mockRoute, id: 'r1', priority: 1 };
      const routeAtStep2 = { ...mockRoute, id: 'r2', priority: 2 };
      const routeAtStep3 = { ...mockRoute, id: 'r3', priority: 3 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: routeAtStep1.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([routeAtStep1, routeAtStep2, routeAtStep3])
        .mockResolvedValueOnce([
          { priority: 1 },
          { priority: 2 },
          { priority: 3 },
        ] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...routeAtStep1,
        priority: 3,
      });

      // Act
      const result = await service.updateRoute(routeAtStep1.id, {
        priority: 3,
      });

      // Assert: r2 -> 1, r3 -> 2, r1 -> 3
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'r2' },
        data: { priority: 1 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'r3' },
        data: { priority: 2 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(3, {
        where: { id: 'r1' },
        data: { priority: 3 },
      });
      expect(result.priority).toBe(3);
    });

    it('should heal non-contiguous priorities when updating an existing route priority', async () => {
      // Arrange: r1 at step 1, r2 stuck at step 3 (gap at step 2)
      const r1 = { ...mockRoute, id: 'r1', priority: 1 };
      const r2 = {
        ...mockRoute,
        id: 'r2',
        gateway: PaymentGateway.CASHFREE,
        priority: 3,
      };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: r2.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([r1, r2])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...r2,
        priority: 1,
      });

      // Act: promote r2 to step 1
      const result = await service.updateRoute(r2.id, { priority: 1 });

      // Assert: r1 moves from 1 -> 2 (not 3), r2 moves from 3 -> 1
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'r1' },
        data: { priority: 2 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'r2' },
        data: { priority: 1 },
      });
      expect(result.priority).toBe(1);
    });

    it('should throw DuplicatePriorityException during priority update if duplicate priority step is detected', async () => {
      // Arrange
      const routeAtStep3 = { ...mockRoute, id: 'r3', priority: 3 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: routeAtStep3.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([
          { ...mockRoute, id: 'r1', priority: 1 },
          { ...mockRoute, id: 'r2', priority: 2 },
          routeAtStep3,
        ])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 1 }] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...routeAtStep3,
        priority: 1,
      });

      // Act & Assert
      await expect(
        service.updateRoute(routeAtStep3.id, { priority: 1 }),
      ).rejects.toThrow(DuplicatePriorityException);
    });

    it('should throw InvalidAmountRangeException if new minAmount exceeds existing maxAmount', async () => {
      // Arrange
      const routeWithMax = { ...mockRoute, maxAmount: 2000 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValue({
        id: routeWithMax.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValue([routeWithMax]);

      // Act & Assert (min > max)
      await expect(
        service.updateRoute(mockRoute.id, { minAmount: 3000 }),
      ).rejects.toThrow(InvalidAmountRangeException);

      // Act & Assert (min === max)
      await expect(
        service.updateRoute(mockRoute.id, { minAmount: 2000 }),
      ).rejects.toThrow(InvalidAmountRangeException);
    });

    it('should throw RouteNotFoundException when updating non-existent route', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce(null);

      // Act & Assert
      await expect(
        service.updateRoute('missing_id', { minAmount: 100 }),
      ).rejects.toThrow(RouteNotFoundException);
    });
  });

  describe('toggleRoute', () => {
    it('should flip enabled from true to false when multiple enabled routes exist', async () => {
      // Arrange: 2 enabled routes exist
      prisma.paymentGatewayRoute.findUnique
        .mockResolvedValueOnce({ id: mockRoute.id, countryCode: 'IN' } as any)
        .mockResolvedValueOnce(mockRoute);
      prisma.paymentGatewayRoute.count.mockResolvedValue(2);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...mockRoute,
        enabled: false,
      });

      // Act
      const result = await service.toggleRoute(mockRoute.id);

      // Assert
      expect(result.enabled).toBe(false);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: mockRoute.id },
        data: { enabled: false },
      });
    });

    it('should throw CannotDisableOnlyGatewayException when toggling off the only enabled route for a country', async () => {
      // Arrange: only 1 enabled route exists
      prisma.paymentGatewayRoute.findUnique
        .mockResolvedValueOnce({ id: mockRoute.id, countryCode: 'IN' } as any)
        .mockResolvedValueOnce(mockRoute);
      prisma.paymentGatewayRoute.count.mockResolvedValue(1);

      // Act & Assert
      await expect(service.toggleRoute(mockRoute.id)).rejects.toThrow(
        CannotDisableOnlyGatewayException,
      );
    });

    it('should allow toggling a disabled route back to enabled', async () => {
      // Arrange: route is currently disabled
      const disabledRoute = { ...mockRoute, enabled: false };
      prisma.paymentGatewayRoute.findUnique
        .mockResolvedValueOnce({
          id: disabledRoute.id,
          countryCode: 'IN',
        } as any)
        .mockResolvedValueOnce(disabledRoute);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...disabledRoute,
        enabled: true,
      });

      // Act
      const result = await service.toggleRoute(disabledRoute.id);

      // Assert
      expect(result.enabled).toBe(true);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: disabledRoute.id },
        data: { enabled: true },
      });
    });

    it('should throw RouteNotFoundException when toggling non-existent route', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce(null);

      // Act & Assert
      await expect(service.toggleRoute('invalid_id')).rejects.toThrow(
        RouteNotFoundException,
      );
    });
  });

  describe('reorderRoutes', () => {
    it('should batch reorder routes assigning steps 1..K in order', async () => {
      // Arrange
      const route1 = { ...mockRoute, id: 'r1', priority: 2 };
      const route2 = { ...mockRoute, id: 'r2', priority: 1 };
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([
          { id: 'r1', priority: 2 },
          { id: 'r2', priority: 1 },
        ] as any)
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any)
        .mockResolvedValueOnce([
          { ...route1, priority: 1 },
          { ...route2, priority: 2 },
        ] as any);
      prisma.paymentGatewayRoute.update.mockResolvedValue(route1);

      // Act: reorder so r1 is step 1, r2 is step 2
      const result = await service.reorderRoutes({
        countryCode: 'IN',
        routeIds: ['r1', 'r2'],
      });

      // Assert
      expect(result[0].priority).toBe(1);
      expect(result[1].priority).toBe(2);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledTimes(2);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'r1' },
        data: { priority: 1 },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'r2' },
        data: { priority: 2 },
      });
    });

    it('should skip updates for routes already at their target priority during reorder', async () => {
      // Arrange
      const route1 = { ...mockRoute, id: 'r1', priority: 1 };
      const route2 = { ...mockRoute, id: 'r2', priority: 2 };
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([
          { id: 'r1', priority: 1 },
          { id: 'r2', priority: 2 },
        ] as any)
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any)
        .mockResolvedValueOnce([route1, route2] as any);

      // Act
      const result = await service.reorderRoutes({
        countryCode: 'IN',
        routeIds: ['r1', 'r2'],
      });

      // Assert
      expect(result).toHaveLength(2);
      expect(prisma.paymentGatewayRoute.update).not.toHaveBeenCalled();
    });

    it('should throw InvalidReorderPayloadException if routeIds length or IDs do not match', async () => {
      // Arrange: DB has 2 routes, payload passes only 1
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([
        { id: 'r1' },
        { id: 'r2' },
      ] as any);

      // Act & Assert
      await expect(
        service.reorderRoutes({
          countryCode: 'IN',
          routeIds: ['r1'],
        }),
      ).rejects.toThrow(InvalidReorderPayloadException);
    });
  });

  describe('deleteRoute', () => {
    it('should delete route and compact priorities for remaining routes', async () => {
      // Arrange: deleting Step 2 out of 3
      const routeStep1 = { ...mockRoute, id: 'r1', priority: 1 };
      const routeStep2 = { ...mockRoute, id: 'r2', priority: 2 };
      const routeStep3 = { ...mockRoute, id: 'r3', priority: 3 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: routeStep2.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([routeStep1, routeStep2, routeStep3])
        .mockResolvedValueOnce([{ priority: 1 }, { priority: 2 }] as any);
      prisma.paymentGatewayRoute.delete.mockResolvedValue(routeStep2);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...routeStep3,
        priority: 2,
      });

      // Act
      await service.deleteRoute(routeStep2.id);

      // Assert
      expect(prisma.paymentGatewayRoute.delete).toHaveBeenCalledWith({
        where: { id: routeStep2.id },
      });
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledTimes(1);
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: 'r3' },
        data: { priority: 2 },
      });
    });

    it('should compact non-contiguous priorities down to 1..N when deleting a route', async () => {
      // Arrange: r1 at step 1, r2 at step 3 (pre-existing gap)
      const routeStep1 = { ...mockRoute, id: 'r1', priority: 1 };
      const routeStep3 = { ...mockRoute, id: 'r3', priority: 3 };
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: routeStep1.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany
        .mockResolvedValueOnce([routeStep1, routeStep3])
        .mockResolvedValueOnce([{ priority: 1 }] as any);
      prisma.paymentGatewayRoute.delete.mockResolvedValue(routeStep1);
      prisma.paymentGatewayRoute.update.mockResolvedValue({
        ...routeStep3,
        priority: 1,
      });

      // Act
      await service.deleteRoute(routeStep1.id);

      // Assert: r3 heals directly from step 3 -> step 1
      expect(prisma.paymentGatewayRoute.update).toHaveBeenCalledWith({
        where: { id: 'r3' },
        data: { priority: 1 },
      });
    });

    it('should throw CannotDeleteOnlyGatewayException when attempting to delete the only gateway for a country', async () => {
      // Arrange: only 1 route exists for the country
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce({
        id: mockRoute.id,
        countryCode: 'IN',
      } as any);
      prisma.paymentGatewayRoute.findMany.mockResolvedValueOnce([mockRoute]);

      // Act & Assert
      await expect(service.deleteRoute(mockRoute.id)).rejects.toThrow(
        CannotDeleteOnlyGatewayException,
      );
    });

    it('should throw RouteNotFoundException when deleting non-existent route', async () => {
      // Arrange
      prisma.paymentGatewayRoute.findUnique.mockResolvedValueOnce(null);

      // Act & Assert
      await expect(service.deleteRoute('invalid_id')).rejects.toThrow(
        RouteNotFoundException,
      );
    });
  });
});
