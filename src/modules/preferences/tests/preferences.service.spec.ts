import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ConsentChannel, ConsentSource } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { AuditActionType } from '@modules/audit/dto';

import {
  ConsentLedgerResponseDto,
  PreferencesResponseDto,
  UpdatePreferencesRequestDto,
} from '../dto';
import { PreferencesService } from '../preferences.service';
import { UnsubscribeTokenService } from '../unsubscribe-token.service';

describe('PreferencesService', () => {
  let service: PreferencesService;
  let prisma: MockPrismaService;
  let clsMock: { get: jest.Mock };
  let eventEmitterMock: { emit: jest.Mock };
  let unsubscribeTokenServiceMock: { verifyToken: jest.Mock };

  const userId = 'user-id-123';

  const mockPreference = {
    id: 'pref-id',
    userId,
    pushEnabled: true,
    whatsappEnabled: true,
    smsEnabled: true,
    emailEnabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    clsMock = {
      get: jest.fn((key: string) => {
        if (key === 'ipAddress') return '192.168.1.1';
        if (key === 'userAgent') return 'BreathAway-iOS/1.0';
        return undefined;
      }),
    };

    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        event: jest.fn(),
        info: jest.fn(),
      }),
      log: jest.fn(),
    };

    eventEmitterMock = { emit: jest.fn() };
    unsubscribeTokenServiceMock = {
      verifyToken: jest.fn().mockReturnValue({
        v: 1,
        sub: userId,
        ch: ConsentChannel.EMAIL,
        purpose: 'email_unsubscribe',
        iat: 1700000000,
        exp: 1707776000,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: clsMock },
        { provide: EventEmitter2, useValue: eventEmitterMock },
        PreferencesService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
        {
          provide: UnsubscribeTokenService,
          useValue: unsubscribeTokenServiceMock,
        },
      ],
    }).compile();

    service = module.get<PreferencesService>(PreferencesService);
    prisma = module.get(PrismaService);
    prisma.$transaction.mockImplementation(async (cb: any) => cb(prisma));
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getPreferences', () => {
    it('should return preferences if found', async () => {
      prisma.notificationPreference.findUnique.mockResolvedValue(
        mockPreference,
      );

      const result = await service.getPreferences(userId);

      expect(prisma.notificationPreference.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(result).toBeDefined();
      expect(result.pushEnabled).toBe(true);
    });

    it('should return default preferences if not found', async () => {
      prisma.notificationPreference.findUnique.mockResolvedValue(null);

      const result = await service.getPreferences(userId);

      expect(prisma.notificationPreference.findUnique).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(result).toBeDefined();
      expect(result.pushEnabled).toBe(true);
    });
  });

  describe('getPreferencesMany', () => {
    it('should return preferences for multiple users including defaults for missing ones', async () => {
      const userIds = ['user-1', 'user-2'];
      const mockPrefList = [
        { ...mockPreference, userId: 'user-1', pushEnabled: false },
      ];

      prisma.notificationPreference.findMany.mockResolvedValue(mockPrefList);

      const result = await service.getPreferencesMany(userIds);

      expect(prisma.notificationPreference.findMany).toHaveBeenCalledWith({
        where: { userId: { in: userIds } },
      });
      expect(result.size).toBe(2);
      expect(result.get('user-1')?.pushEnabled).toBe(false); // Found in DB
      expect(result.get('user-2')?.pushEnabled).toBe(true); // Default fallback
    });

    it('should return empty map for empty input array', async () => {
      const result = await service.getPreferencesMany([]);
      expect(result.size).toBe(0);
      expect(prisma.notificationPreference.findMany).not.toHaveBeenCalled();
    });
  });

  describe('updatePreferences', () => {
    it('should upsert preferences and append changed channels to ConsentLedger', async () => {
      const dto: UpdatePreferencesRequestDto = {
        pushEnabled: false,
        whatsappEnabled: false,
      };
      const updatedPreference = {
        ...mockPreference,
        pushEnabled: false,
        whatsappEnabled: false,
      };

      prisma.notificationPreference.findUnique.mockResolvedValue(
        mockPreference,
      );
      prisma.notificationPreference.upsert.mockResolvedValue(updatedPreference);
      prisma.consentLedger.createMany.mockResolvedValue({ count: 2 });

      const result = await service.updatePreferences(userId, dto);

      expect(prisma.notificationPreference.upsert).toHaveBeenCalledWith({
        where: { userId },
        update: { pushEnabled: false, whatsappEnabled: false },
        create: {
          userId,
          pushEnabled: false,
          whatsappEnabled: false,
          smsEnabled: true,
          emailEnabled: true,
        },
      });

      expect(prisma.consentLedger.createMany).toHaveBeenCalledWith({
        data: [
          {
            userId,
            channel: ConsentChannel.PUSH,
            consentGranted: false,
            source: ConsentSource.USER_TOGGLE,
            ipAddress: '192.168.1.1',
            userAgent: 'BreathAway-iOS/1.0',
          },
          {
            userId,
            channel: ConsentChannel.WHATSAPP,
            consentGranted: false,
            source: ConsentSource.USER_TOGGLE,
            ipAddress: '192.168.1.1',
            userAgent: 'BreathAway-iOS/1.0',
          },
        ],
      });

      expect(result).toBeDefined();
      expect(result.pushEnabled).toBe(false);
      expect(result.whatsappEnabled).toBe(false);
    });

    it('should not write to ConsentLedger if incoming values match existing state', async () => {
      const dto: UpdatePreferencesRequestDto = { pushEnabled: true };
      const updatedPreference = { ...mockPreference, pushEnabled: true };

      prisma.notificationPreference.findUnique.mockResolvedValue(
        mockPreference,
      );
      prisma.notificationPreference.upsert.mockResolvedValue(updatedPreference);

      const result = await service.updatePreferences(userId, dto);

      expect(prisma.notificationPreference.upsert).toHaveBeenCalled();
      expect(prisma.consentLedger.createMany).not.toHaveBeenCalled();
      expect(result.pushEnabled).toBe(true);
    });
  });

  describe('getConsentHistory', () => {
    it('should return paginated consent ledger entries with pagination metadata', async () => {
      const mockHistory: ConsentLedgerResponseDto[] = [
        {
          id: 'ledger-2',
          channel: ConsentChannel.WHATSAPP,
          consentGranted: false,
          source: ConsentSource.USER_TOGGLE,
          createdAt: new Date('2026-10-14T10:00:00Z'),
        },
        {
          id: 'ledger-1',
          channel: ConsentChannel.WHATSAPP,
          consentGranted: true,
          source: ConsentSource.SIGNUP,
          createdAt: new Date('2026-10-14T09:00:00Z'),
        },
      ];

      prisma.consentLedger.count.mockResolvedValue(2);
      prisma.consentLedger.findMany.mockResolvedValue(mockHistory as any);

      const result = await service.getConsentHistory(userId, {
        page: 1,
        limit: 10,
      });

      expect(prisma.consentLedger.count).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.consentLedger.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 10,
        select: {
          id: true,
          channel: true,
          consentGranted: true,
          source: true,
          createdAt: true,
        },
      });
      expect(result.data).toHaveLength(2);
      expect(result.data[0].id).toBe('ledger-2');
      expect(result.meta).toEqual({
        page: 1,
        limit: 10,
        total: 2,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });
    });

    it('should filter by channel when channel is provided', async () => {
      prisma.consentLedger.count.mockResolvedValue(1);
      prisma.consentLedger.findMany.mockResolvedValue([]);

      await service.getConsentHistory(userId, {
        channel: ConsentChannel.PUSH,
      });

      expect(prisma.consentLedger.count).toHaveBeenCalledWith({
        where: { userId, channel: ConsentChannel.PUSH },
      });
      expect(prisma.consentLedger.findMany).toHaveBeenCalledWith({
        where: { userId, channel: ConsentChannel.PUSH },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 20,
        select: {
          id: true,
          channel: true,
          consentGranted: true,
          source: true,
          createdAt: true,
        },
      });
    });
  });

  describe('unsubscribeEmailByToken', () => {
    it('disables emailEnabled and records ConsentSource.UNSUBSCRIBE_LINK when email was enabled', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        deletedAt: null,
      } as never);
      prisma.notificationPreference.findUnique.mockResolvedValue(
        mockPreference,
      );
      prisma.notificationPreference.upsert.mockResolvedValue({
        ...mockPreference,
        emailEnabled: false,
      });
      prisma.consentLedger.create.mockResolvedValue({
        id: 'ledger-1',
      } as never);

      const result = await service.unsubscribeEmailByToken('signed.token');

      expect(unsubscribeTokenServiceMock.verifyToken).toHaveBeenCalledWith(
        'signed.token',
      );
      expect(prisma.notificationPreference.upsert).toHaveBeenCalledWith({
        where: { userId },
        update: { emailEnabled: false },
        create: {
          userId,
          pushEnabled: true,
          whatsappEnabled: true,
          smsEnabled: true,
          emailEnabled: false,
        },
      });
      expect(prisma.consentLedger.create).toHaveBeenCalledWith({
        data: {
          userId,
          channel: ConsentChannel.EMAIL,
          consentGranted: false,
          source: ConsentSource.UNSUBSCRIBE_LINK,
          ipAddress: '192.168.1.1',
          userAgent: 'BreathAway-iOS/1.0',
        },
      });
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: AuditActionType.PREFERENCES_UPDATED,
          userId,
          metadata: expect.objectContaining({
            source: ConsentSource.UNSUBSCRIBE_LINK,
          }),
        }),
      );
      expect(result).toEqual({
        unsubscribed: true,
        channel: ConsentChannel.EMAIL,
        emailEnabled: false,
        alreadyUnsubscribed: false,
        message: 'You have been unsubscribed from BreathAway emails.',
      });
    });

    it('is idempotent when emailEnabled is already false (skips duplicate ConsentLedger row)', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: userId,
        deletedAt: null,
      } as never);
      prisma.notificationPreference.findUnique.mockResolvedValue({
        ...mockPreference,
        emailEnabled: false,
      });
      prisma.notificationPreference.upsert.mockResolvedValue({
        ...mockPreference,
        emailEnabled: false,
      });

      const result = await service.unsubscribeEmailByToken('signed.token');

      expect(prisma.consentLedger.create).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      expect(result).toEqual({
        unsubscribed: true,
        channel: ConsentChannel.EMAIL,
        emailEnabled: false,
        alreadyUnsubscribed: true,
        message: 'You are already unsubscribed from BreathAway emails.',
      });
    });

    it('throws BadRequestException when token is empty and NotFoundException when user does not exist', async () => {
      await expect(service.unsubscribeEmailByToken('  ')).rejects.toThrow(
        BadRequestException,
      );

      prisma.user.findUnique.mockResolvedValue(null);
      await expect(
        service.unsubscribeEmailByToken('signed.token'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
