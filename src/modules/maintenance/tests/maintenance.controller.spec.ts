import { GoneException } from '@nestjs/common';
import { LazyModuleLoader, Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { THROTTLER_SKIP } from '@nestjs/throttler/dist/throttler.constants';
import { ClsService } from 'nestjs-cls';

import { GcpOidcAuthGuard } from '@common/guards';
import { LoggerService } from '@core/logger';
import { WhatsAppDeliveryRetryService } from '@modules/notifications/whatsapp/whatsapp-delivery-retry.service';

import { PaymentsReconciliationService } from '../../payments/payments.reconciliation';
import { MaintenanceController } from '../maintenance.controller';
import { MaintenanceService } from '../maintenance.service';

describe('MaintenanceController', () => {
  let controller: MaintenanceController;
  let service: jest.Mocked<MaintenanceService>;
  let reconciliationService: jest.Mocked<PaymentsReconciliationService>;
  let whatsAppDeliveryRetryService: jest.Mocked<WhatsAppDeliveryRetryService>;
  let lazyModuleLoader: { load: jest.Mock };

  beforeEach(async () => {
    const mockMaintenanceService = {
      expireCreditBundles: jest.fn(),
      expireSubscriptions: jest.fn(),
      warnExpiringCreditBundles: jest.fn(),
      purgeExpiredUserSessions: jest.fn(),
      purgeOldNotifications: jest.fn(),
    };

    const mockReconciliationService = {
      reconcileStaleOrders: jest.fn(),
    };

    const mockWhatsAppDeliveryRetryService = {
      processDueDeliveries: jest.fn(),
    };

    const mockModuleRef = {
      get: jest.fn((token: unknown) => {
        if (token === MaintenanceService) return mockMaintenanceService;
        if (token === PaymentsReconciliationService)
          return mockReconciliationService;
        if (token === WhatsAppDeliveryRetryService)
          return mockWhatsAppDeliveryRetryService;
        return undefined;
      }),
    };

    lazyModuleLoader = {
      load: jest.fn().mockResolvedValue(mockModuleRef),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MaintenanceController],
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: LazyModuleLoader, useValue: lazyModuleLoader },
        { provide: MaintenanceService, useValue: mockMaintenanceService },
        {
          provide: PaymentsReconciliationService,
          useValue: mockReconciliationService,
        },
        {
          provide: WhatsAppDeliveryRetryService,
          useValue: mockWhatsAppDeliveryRetryService,
        },
        { provide: LoggerService, useValue: loggerServiceMock },
      ],
    })
      .overrideGuard(GcpOidcAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<MaintenanceController>(MaintenanceController);
    service = module.get(MaintenanceService);
    reconciliationService = module.get(PaymentsReconciliationService);
    whatsAppDeliveryRetryService = module.get(WhatsAppDeliveryRetryService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('expireCreditBundles', () => {
    it('should delegate to maintenanceService.expireCreditBundles', async () => {
      // Arrange
      const expectedResult = { batchesPublished: 2, totalUsersEnqueued: 150 };
      service.expireCreditBundles.mockResolvedValue(expectedResult);

      // Act
      const result = await controller.expireCreditBundles();

      // Assert
      expect(service.expireCreditBundles).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expectedResult);
    });
  });

  describe('expireSubscriptions', () => {
    it('should delegate to maintenanceService.expireSubscriptions', async () => {
      // Arrange
      const expectedResult = { expiredCount: 5 };
      service.expireSubscriptions.mockResolvedValue(expectedResult as never);

      // Act
      const result = await controller.expireSubscriptions();

      // Assert
      expect(service.expireSubscriptions).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expectedResult);
    });
  });

  describe('warnExpiringBundles', () => {
    it('should delegate to maintenanceService.warnExpiringCreditBundles', async () => {
      // Arrange
      const expectedResult = { batchesPublished: 1, totalUsersEnqueued: 25 };
      service.warnExpiringCreditBundles.mockResolvedValue(expectedResult);

      // Act
      const result = await controller.warnExpiringBundles();

      // Assert
      expect(service.warnExpiringCreditBundles).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expectedResult);
    });
  });

  describe('reconcilePayments', () => {
    it('should delegate to paymentsReconciliationService.reconcileStaleOrders', async () => {
      // Arrange
      const expectedResult = { total: 3, settled: 2, failed: 0, expired: 1 };
      reconciliationService.reconcileStaleOrders.mockResolvedValue(
        expectedResult,
      );

      // Act
      const result = await controller.reconcilePayments();

      // Assert
      expect(reconciliationService.reconcileStaleOrders).toHaveBeenCalledTimes(
        1,
      );
      expect(result).toEqual(expectedResult);
    });
  });

  describe('rotateInstagramToken', () => {
    it('should throw GoneException without loading MaintenanceWorkerModule', () => {
      // Act & Assert
      expect(() => controller.rotateInstagramToken()).toThrow(GoneException);
      expect(lazyModuleLoader.load).not.toHaveBeenCalled();
    });
  });

  describe('purgeExpiredSessions', () => {
    it('should invoke maintenanceService.purgeExpiredUserSessions', async () => {
      // Arrange
      service.purgeExpiredUserSessions.mockResolvedValue({
        deletedCount: 15,
        cutoffDate: '2026-09-27T00:00:00.000Z',
      });

      // Act
      await controller.purgeExpiredSessions();

      // Assert
      expect(service.purgeExpiredUserSessions).toHaveBeenCalledTimes(1);
    });
  });

  describe('purgeOldNotifications', () => {
    it('should invoke maintenanceService.purgeOldNotifications', async () => {
      // Arrange
      service.purgeOldNotifications.mockResolvedValue({
        deletedCount: 25,
        cutoffDate: '2026-09-27T00:00:00.000Z',
      });

      // Act
      await controller.purgeOldNotifications();

      // Assert
      expect(service.purgeOldNotifications).toHaveBeenCalledTimes(1);
    });
  });

  describe('processWhatsAppDeliveries', () => {
    it('should delegate to whatsAppDeliveryRetryService.processDueDeliveries', async () => {
      // Arrange
      const expected = {
        claimed: 3,
        delivered: 1,
        pendingStatus: 1,
        scheduledRetry: 1,
        resent: 0,
        skippedStale: 0,
        exhausted: 0,
      };
      whatsAppDeliveryRetryService.processDueDeliveries.mockResolvedValue(
        expected,
      );

      // Act
      const result = await controller.processWhatsAppDeliveries();

      // Assert
      expect(
        whatsAppDeliveryRetryService.processDueDeliveries,
      ).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expected);
    });
  });

  describe('Rate Limiting Bypass Verification', () => {
    it('should bypass all throttler tiers on MaintenanceController', () => {
      const reflector = new Reflector();
      expect(
        reflector.get(THROTTLER_SKIP + 'default', MaintenanceController),
      ).toBe(true);
      expect(
        reflector.get(THROTTLER_SKIP + 'short', MaintenanceController),
      ).toBe(true);
      expect(
        reflector.get(THROTTLER_SKIP + 'medium', MaintenanceController),
      ).toBe(true);
      expect(
        reflector.get(THROTTLER_SKIP + 'long', MaintenanceController),
      ).toBe(true);
    });
  });
});
