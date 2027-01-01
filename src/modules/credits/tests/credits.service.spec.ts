import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import {
  CreditLedger,
  CreditSource,
  CreditTransactionType,
  Prisma,
} from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { DateUtil } from '@common/utils/date.utils';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import {
  CREDIT_BUNDLE_EXPIRING_EVENT,
  CREDITS_PURCHASED_EVENT,
  CREDITS_USED_EVENT,
} from '../events';
import {
  LedgerEntryNotFoundException,
  InvalidCreditSourceException,
  InsufficientCreditsException,
} from '../application/exceptions';
import { CreditsService } from '../credits.service';
import {
  ConsumeCreditsRequestDto,
  CreditLedgerQueryRequestDto,
  GrantCreditsRequestDto,
} from '../dto';
import { CreditStatusFilter } from '../enums';

describe('CreditsService', () => {
  let service: CreditsService;
  let prisma: MockPrismaService;
  let eventEmitter: { emit: jest.Mock };

  const userId = 'user-id-123';
  const entryId = 'entry-id-123';

  const mockLedgerEntry: CreditLedger = {
    id: entryId,
    userId,
    transactionType: CreditTransactionType.CREDIT,
    amount: 10,
    source: CreditSource.PURCHASE,
    referenceId: 'ref-123',
    expiresAt: null,
    createdAt: DateUtil.now(),
  };

  beforeEach(async () => {
    const mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      event: jest.fn(),
    };
    const loggerServiceMock = {
      forContext: jest.fn().mockReturnValue(mockLogger),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ClsService, useValue: { get: jest.fn() } },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        CreditsService,
        { provide: PrismaService, useValue: createPrismaMock() },
        { provide: LoggerService, useValue: loggerServiceMock },
      ],
    }).compile();

    service = module.get<CreditsService>(CreditsService);
    prisma = module.get(PrismaService);
    eventEmitter = module.get(EventEmitter2);
    prisma.creditLedger.findMany.mockResolvedValue([]);
    (prisma.$transaction as jest.Mock).mockImplementation(
      (cb: (tx: unknown) => unknown) =>
        typeof cb === 'function' ? cb(prisma) : cb,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('getBalance', () => {
    it('should calculate balance correctly with active credits and non-expired debits', async () => {
      // Arrange — 50 credits active, 20 spent via LIKE_USAGE
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 50,
          source: CreditSource.PURCHASE,
          expiresAt: null,
          createdAt: DateUtil.now(),
        },
        {
          transactionType: CreditTransactionType.DEBIT,
          amount: 20,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: DateUtil.now(),
        },
      ] as any);

      // Act
      const result = await service.getBalance(userId);

      // Assert
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith({
        where: { userId },
        select: {
          transactionType: true,
          amount: true,
          source: true,
          expiresAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      });
      expect(result).toBe(30);
    });

    it('should return 0 when no ledger entries exist', async () => {
      // Arrange
      prisma.creditLedger.findMany.mockResolvedValueOnce([]);

      // Act
      const result = await service.getBalance(userId);

      // Assert
      expect(result).toBe(0);
    });

    it('should charge the spend against the earliest-expiring bundle (FIFO), leaving later bundle untouched', async () => {
      // Arrange — reproduces the exact user scenario:
      //   Jul 20: +5 credits, expires Jul 29
      //   Jul 22: +5 credits, expires Jul 31
      //   Jul 23: -1 LIKE_USAGE
      //   Querying on Jul 30 — Jul 29 bundle has expired.
      //
      // Expected: balance = 5, NOT 4.
      // The 1 debit is allocated against the Jul 29 bundle (FIFO), which is
      // now expired and excluded. The Jul 31 bundle is entirely untouched.
      const jul29Expiry = new Date('2026-07-29T18:29:59.999Z'); // 23:59:59 IST
      const jul31Expiry = new Date('2026-07-31T18:29:59.999Z');

      // Simulate querying on Jul 30 IST — Jul 29 bundle is past its expiry
      jest.useFakeTimers().setSystemTime(new Date('2026-07-30T00:30:00+05:30'));

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: jul29Expiry,
          createdAt: new Date('2026-07-20T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: jul31Expiry,
          createdAt: new Date('2026-07-22T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-23T00:00:00Z'),
        },
      ] as any);

      // Act
      const result = await service.getBalance(userId);

      // Assert — Jul 31 bundle (5) is fully intact; the 1 debit was absorbed
      // by the expired Jul 29 bundle via FIFO allocation.
      expect(result).toBe(5);

      jest.useRealTimers();
    });

    it('should charge the spend against the earliest-expiring bundle (FIFO), pre-cron (no EXPIRED rows yet)', async () => {
      // Arrange — same scenario as above but the cron has NOT yet run, so no
      // EXPIRED DEBIT row exists for the Jul 29 bundle. The balance must still
      // be 5, proving the result is cron-independent.
      const jul29Expiry = new Date('2026-07-29T18:29:59.999Z');
      const jul31Expiry = new Date('2026-07-31T18:29:59.999Z');

      jest.useFakeTimers().setSystemTime(new Date('2026-07-30T00:30:00+05:30'));

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: jul29Expiry,
          createdAt: new Date('2026-07-20T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: jul31Expiry,
          createdAt: new Date('2026-07-22T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-23T00:00:00Z'),
        },
        // No EXPIRED row — cron has not run yet
      ] as any);

      // Act
      const result = await service.getBalance(userId);

      // Assert — must be 5 even without the cron's compensating DEBIT row
      expect(result).toBe(5);

      jest.useRealTimers();
    });

    it('should exclude expired CREDIT bundles that were fully unused (no debits)', async () => {
      // Arrange — 10 credits expired, no usage. Cron has not run.
      const pastExpiry = new Date(Date.now() - 1000);
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          source: CreditSource.PURCHASE,
          expiresAt: pastExpiry,
          createdAt: DateUtil.now(),
        },
      ] as any);

      // Act
      const result = await service.getBalance(userId);

      // Assert — expired, untouched bundle contributes 0
      expect(result).toBe(0);
    });

    it('should not double-deduct when EXPIRED cron rows are present in the ledger', async () => {
      // Arrange — cron has run and inserted an EXPIRED DEBIT for the lapsed bundle.
      // EXPIRED rows must be excluded from the debit sum (they close the books on
      // an already-excluded CREDIT; counting them would produce a negative balance).
      const pastExpiry = new Date(Date.now() - 1000);
      const future = new Date(Date.now() + 86_400_000);
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: pastExpiry,
          createdAt: new Date('2026-07-20T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: future,
          createdAt: new Date('2026-07-22T00:00:00Z'),
        },
        {
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-23T00:00:00Z'),
        },
        {
          // EXPIRED DEBIT inserted by cron for the lapsed bundle
          transactionType: CreditTransactionType.DEBIT,
          amount: 4,
          source: CreditSource.EXPIRED,
          expiresAt: null,
          createdAt: new Date('2026-07-29T18:30:00Z'),
        },
      ] as any);

      // Act
      const result = await service.getBalance(userId);

      // Assert — same result as pre-cron: EXPIRED DEBIT is excluded correctly
      expect(result).toBe(5);
    });
  });

  describe('getExpiringCredits', () => {
    it('should return unexpired bundles with unused balance after FIFO debits', async () => {
      // Arrange
      const now = new Date('2026-07-20T10:00:00Z');
      jest.useFakeTimers().setSystemTime(now);
      const jul25Expiry = new Date('2026-07-25T10:00:00Z');
      const jul30Expiry = new Date('2026-07-30T10:00:00Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bundle-1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          source: CreditSource.PURCHASE,
          expiresAt: jul25Expiry,
          createdAt: new Date('2026-07-15T10:00:00Z'),
        },
        {
          id: 'bundle-2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 20,
          source: CreditSource.PURCHASE,
          expiresAt: jul30Expiry,
          createdAt: new Date('2026-07-16T10:00:00Z'),
        },
        {
          id: 'debit-1',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-17T10:00:00Z'),
        },
      ] as any);

      // Act
      const result = await service.getExpiringCredits(userId);

      // Assert
      expect(result).toEqual([
        {
          creditId: 'bundle-1',
          remainingBalance: 5,
          expiresAt: jul25Expiry,
        },
        {
          creditId: 'bundle-2',
          remainingBalance: 20,
          expiresAt: jul30Expiry,
        },
      ]);
      jest.useRealTimers();
    });

    it('should exclude expired bundles or bundles with zero remaining balance', async () => {
      // Arrange
      const now = new Date('2026-07-26T10:00:00Z');
      jest.useFakeTimers().setSystemTime(now);
      const pastExpiry = new Date('2026-07-25T10:00:00Z');
      const futureExpiry = new Date('2026-07-30T10:00:00Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bundle-1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          source: CreditSource.PURCHASE,
          expiresAt: pastExpiry,
          createdAt: new Date('2026-07-15T10:00:00Z'),
        },
        {
          id: 'bundle-2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          expiresAt: futureExpiry,
          createdAt: new Date('2026-07-16T10:00:00Z'),
        },
        {
          id: 'debit-1',
          transactionType: CreditTransactionType.DEBIT,
          amount: 15,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-17T10:00:00Z'),
        },
      ] as any);

      // Act
      const result = await service.getExpiringCredits(userId);

      // Assert
      expect(result).toEqual([]);
      jest.useRealTimers();
    });

    it('should respect custom transaction client if passed', async () => {
      // Arrange
      const mockTx = {
        creditLedger: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };

      // Act
      const result = await service.getExpiringCredits(userId, mockTx as any);

      // Assert
      expect(mockTx.creditLedger.findMany).toHaveBeenCalled();
      expect(prisma.creditLedger.findMany).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });
  });

  describe('getLedger', () => {
    it('should return paginated credit ledger with default query', async () => {
      // Arrange
      prisma.creditLedger.count.mockResolvedValue(1);
      prisma.creditLedger.findMany.mockResolvedValue([mockLedgerEntry]);

      // Act
      const result = await service.getLedger(userId, {});

      // Assert
      expect(prisma.creditLedger.count).toHaveBeenCalledWith({
        where: { userId },
      });
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 20,
        select: expect.any(Object),
      });
      expect(result).toEqual({
        data: [
          {
            ...mockLedgerEntry,
            createdAt: mockLedgerEntry.createdAt,
            expiresAt: mockLedgerEntry.expiresAt
              ? mockLedgerEntry.expiresAt.toISOString()
              : null,
          },
        ],
        meta: {
          page: 1,
          limit: 20,
          total: 1,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      });
    });

    it('should apply filters correctly', async () => {
      // Arrange
      const query: CreditLedgerQueryRequestDto = {
        page: 2,
        limit: 10,
        transactionType: CreditTransactionType.CREDIT,
        source: [CreditSource.PURCHASE],
        createdFrom: '2023-01-01',
        createdTo: '2023-12-31',
        search: 'ref',
        creditStatus: CreditStatusFilter.ACTIVE,
        expiresWithinDays: 7,
      };
      prisma.creditLedger.count.mockResolvedValue(11);
      prisma.creditLedger.findMany.mockResolvedValue([mockLedgerEntry]);

      // Act
      await service.getLedger(userId, query);

      // Assert
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 10,
          take: 10,
          where: expect.objectContaining({
            userId,
            transactionType: CreditTransactionType.CREDIT,
            source: { in: [CreditSource.PURCHASE] },
            referenceId: { contains: 'ref', mode: 'insensitive' },
          }),
        }),
      );
    });

    it('should handle EXPIRED credit status filter', async () => {
      // Arrange
      const query: CreditLedgerQueryRequestDto = {
        creditStatus: CreditStatusFilter.EXPIRED,
      };
      prisma.creditLedger.count.mockResolvedValue(1);
      prisma.creditLedger.findMany.mockResolvedValue([mockLedgerEntry]);

      // Act
      await service.getLedger(userId, query);

      // Assert
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            expiresAt: { lte: expect.any(Date) },
          }),
        }),
      );
    });

    it('should handle dates with T included', async () => {
      // Arrange
      const query: CreditLedgerQueryRequestDto = {
        createdTo: '2023-12-31T12:00:00Z',
      };
      prisma.creditLedger.count.mockResolvedValue(1);
      prisma.creditLedger.findMany.mockResolvedValue([mockLedgerEntry]);

      // Act
      await service.getLedger(userId, query);

      // Assert
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: expect.objectContaining({
              lte: DateUtil.parse('2023-12-31T12:00:00Z'),
            }),
          }),
        }),
      );
    });

    it('should defensively clamp limit to 100 when passed a larger value', async () => {
      // Arrange
      prisma.creditLedger.count.mockResolvedValue(1);
      prisma.creditLedger.findMany.mockResolvedValue([mockLedgerEntry]);

      // Act
      const result = await service.getLedger(userId, { limit: 10000 });

      // Assert
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 100,
        }),
      );
      expect(result.meta.limit).toBe(100);
    });
  });

  describe('getLedgerEntry', () => {
    it('should return specific ledger entry', async () => {
      // Arrange
      prisma.creditLedger.findFirst.mockResolvedValue(mockLedgerEntry);

      // Act
      const result = await service.getLedgerEntry(userId, entryId);

      // Assert
      expect(prisma.creditLedger.findFirst).toHaveBeenCalledWith({
        where: { id: entryId, userId },
        select: expect.any(Object),
      });
      expect(result).toEqual({
        ...mockLedgerEntry,
        createdAt: mockLedgerEntry.createdAt,
        expiresAt: mockLedgerEntry.expiresAt
          ? mockLedgerEntry.expiresAt.toISOString()
          : null,
      });
    });

    it('should throw LedgerEntryNotFoundException if entry not found', async () => {
      // Arrange
      prisma.creditLedger.findFirst.mockResolvedValue(null);

      // Act & Assert
      await expect(service.getLedgerEntry(userId, entryId)).rejects.toThrow(
        new LedgerEntryNotFoundException(),
      );
    });
  });

  describe('grantCredits', () => {
    const dto: GrantCreditsRequestDto = {
      userId,
      amount: 10,
      source: CreditSource.PURCHASE,
    };

    it('should throw InvalidCreditSourceException if source is LIKE_USAGE', async () => {
      // Act & Assert
      await expect(
        service.grantCredits({ ...dto, source: CreditSource.LIKE_USAGE }),
      ).rejects.toThrow(new InvalidCreditSourceException());
    });

    it('should grant credits successfully', async () => {
      // Arrange
      prisma.creditLedger.create.mockResolvedValue(mockLedgerEntry);

      // Act
      const result = await service.grantCredits(dto);

      // Assert
      expect(prisma.creditLedger.create).toHaveBeenCalledWith({
        data: {
          userId,
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          source: CreditSource.PURCHASE,
          referenceId: undefined,
          // PURCHASE credits are permanent — no expiry date.
          expiresAt: null,
        },
      });
      expect(result).toEqual({
        ...mockLedgerEntry,
        createdAt: mockLedgerEntry.createdAt,
        expiresAt: mockLedgerEntry.expiresAt
          ? mockLedgerEntry.expiresAt.toISOString()
          : null,
      });
    });

    it('should emit CREDITS_PURCHASED event when source is PURCHASE', async () => {
      prisma.creditLedger.create.mockResolvedValue(mockLedgerEntry);
      jest.spyOn(service, 'getBalance').mockResolvedValue(20);

      await service.grantCredits(dto);

      await new Promise((resolve) => setImmediate(resolve));

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDITS_PURCHASED_EVENT,
        expect.objectContaining({
          userId,
          amount: 10,
          balance: 20,
        }),
      );
    });

    it('should emit CREDITS_PURCHASED event passing transaction client when called with tx', async () => {
      const mockTx = {
        creditLedger: {
          create: jest.fn().mockResolvedValue(mockLedgerEntry),
        },
      } as unknown as Prisma.TransactionClient;

      const getBalanceSpy = jest
        .spyOn(service, 'getBalance')
        .mockResolvedValue(20);

      await service.grantCredits(dto, mockTx);

      expect(getBalanceSpy).toHaveBeenCalledWith(userId, mockTx);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDITS_PURCHASED_EVENT,
        expect.objectContaining({
          userId,
          amount: 10,
          balance: 20,
        }),
      );
    });
  });

  describe('consumeCredits', () => {
    const dto: ConsumeCreditsRequestDto = {
      userId,
      amount: 10,
      referenceId: 'like-ref-123',
    };

    it('should throw InsufficientCreditsException if insufficient credits', async () => {
      // Arrange
      jest.spyOn(service, 'getBalance').mockResolvedValue(5);

      // Act & Assert
      await expect(service.consumeCredits(dto)).rejects.toThrow(
        new InsufficientCreditsException(),
      );
    });

    it('should consume credits successfully', async () => {
      // Arrange
      jest.spyOn(service, 'getBalance').mockResolvedValue(15);
      prisma.creditLedger.create.mockResolvedValue(mockLedgerEntry);

      // Act
      const result = await service.consumeCredits(dto);

      // Assert
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.creditLedger.create).toHaveBeenCalledWith({
        data: {
          userId,
          transactionType: CreditTransactionType.DEBIT,
          amount: 10,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like-ref-123',
        },
      });
      expect(result).toEqual({
        ...mockLedgerEntry,
        createdAt: mockLedgerEntry.createdAt,
        expiresAt: mockLedgerEntry.expiresAt
          ? mockLedgerEntry.expiresAt.toISOString()
          : null,
      });
    });

    it('should emit CREDITS_USED event when credits are consumed for like usage', async () => {
      jest.spyOn(service, 'getBalance').mockResolvedValue(15);
      prisma.creditLedger.create.mockResolvedValue({
        ...mockLedgerEntry,
        source: CreditSource.LIKE_USAGE,
      });

      await service.consumeCredits(dto);
      await new Promise((resolve) => setImmediate(resolve));

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDITS_USED_EVENT,
        expect.objectContaining({
          userId,
          amount: 10,
          balance: 15,
        }),
      );
    });

    it('should emit CREDITS_USED event passing transaction client when called with tx', async () => {
      const mockTx = {
        creditLedger: {
          create: jest.fn().mockResolvedValue({
            ...mockLedgerEntry,
            source: CreditSource.LIKE_USAGE,
          }),
        },
      } as unknown as Prisma.TransactionClient;

      const getBalanceSpy = jest
        .spyOn(service, 'getBalance')
        .mockResolvedValue(15);

      await service.consumeCredits(dto, mockTx);

      expect(getBalanceSpy).toHaveBeenCalledWith(userId, mockTx);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDITS_USED_EVENT,
        expect.objectContaining({
          userId,
          amount: 10,
          balance: 15,
        }),
      );
    });

    it('should log error and rethrow when database creation fails in consumeCredits', async () => {
      // Arrange
      const dto: ConsumeCreditsRequestDto = {
        userId,
        amount: 10,
        referenceId: 'ref-db-fail',
      };
      jest.spyOn(service, 'hasSufficientCredits').mockResolvedValue(true);
      const dbError = new Error('Prisma debit write failure');
      prisma.creditLedger.create.mockRejectedValue(dbError);

      // Act & Assert
      await expect(service.consumeCredits(dto)).rejects.toThrow(dbError);
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        CREDITS_USED_EVENT,
        expect.anything(),
      );
    });

    it('should discard CREDITS_USED_EVENT if transaction fails on commit', async () => {
      // Arrange
      jest.spyOn(service, 'getBalance').mockResolvedValue(15);
      prisma.creditLedger.create.mockResolvedValue({
        ...mockLedgerEntry,
        source: CreditSource.LIKE_USAGE,
      });
      const commitError = new Error('Serialization failure on commit');
      prisma.$transaction.mockImplementationOnce(async (cb: any) => {
        await cb(prisma);
        throw commitError;
      });

      // Act & Assert
      await expect(service.consumeCredits(dto)).rejects.toThrow(commitError);
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        CREDITS_USED_EVENT,
        expect.anything(),
      );
    });
  });

  describe('hasSufficientCredits', () => {
    it('should return true if balance is sufficient', async () => {
      // Arrange
      jest.spyOn(service, 'getBalance').mockResolvedValue(10);

      // Act
      const result = await service.hasSufficientCredits(userId, 5);

      // Assert
      expect(result).toBe(true);
    });

    it('should return false if balance is insufficient', async () => {
      // Arrange
      jest.spyOn(service, 'getBalance').mockResolvedValue(5);

      // Act
      const result = await service.hasSufficientCredits(userId, 10);

      // Assert
      expect(result).toBe(false);
    });
  });
  describe('expireCreditsForUsers', () => {
    it('should allocate the 1 spend against the earliest-expiring bundle and expire its unused remainder', async () => {
      // Arrange — reproduces the production scenario verified on 2026-07-29:
      //   Jun 29: +5 credits (testing-2 bundle), expires Jul 27 00:00Z
      //   Jul 02: -1 LIKE_USAGE debit
      //   Jul 27: +5 credits (testing-expiry-1), expires Jul 29 00:00Z
      //   Jul 28: +5 credits (testing-expiry-2), expires Jul 31 00:00Z
      //   Jul 28: +7 credits (testing-expiry-3), expires Jul 30 18:29Z
      //   Cron asOf = 2026-07-29T18:19:34Z
      //
      // Expected EXPIRED rows:
      //   -4 EXPIRED for the Jun 29 bundle (5 granted − 1 consumed = 4 unused)
      //   -5 EXPIRED for the Jul 27 bundle (fully unused, 0 debits remaining)
      const asOf = new Date('2026-07-29T18:19:34Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        // CREDIT bundles
        {
          id: '01KWA3T18S', // testing-2, earliest expiry
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-27T00:00:00Z'),
          createdAt: new Date('2026-06-29T16:36:11Z'),
        },
        {
          id: '01KYJC8NXH', // testing-expiry-1
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-29T00:00:00Z'),
          createdAt: new Date('2026-07-27T18:09:18Z'),
        },
        {
          id: '01KYMPFY5T', // testing-expiry-3
          transactionType: CreditTransactionType.CREDIT,
          amount: 7,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-30T18:29:59.999Z'),
          createdAt: new Date('2026-07-28T15:46:31Z'),
        },
        {
          id: '01KYK974T6', // testing-expiry-2
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-31T00:00:00Z'),
          createdAt: new Date('2026-07-28T02:35:17Z'),
        },
        // DEBIT
        {
          id: '01KWGS8GC7',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-02T06:46:32Z'),
        },
      ] as any);

      // Act
      const result = await service.expireCreditsForUsers([userId], asOf);

      // Assert — exactly 2 EXPIRED DEBIT rows must be inserted
      expect(prisma.creditLedger.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          // testing-2 bundle: 5 granted − 1 LIKE_USAGE absorbed = 4 unused
          expect.objectContaining({
            referenceId: '01KWA3T18S',
            amount: 4,
            source: CreditSource.EXPIRED,
          }),
          // testing-expiry-1: 5 granted − 0 remaining debits = 5 unused
          expect.objectContaining({
            referenceId: '01KYJC8NXH',
            amount: 5,
            source: CreditSource.EXPIRED,
          }),
        ]),
        skipDuplicates: true,
      });
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalled();

      // testing-expiry-2 (Jul 31) and testing-expiry-3 (Jul 30) must NOT be expired yet
      const call = (prisma.creditLedger.createMany as jest.Mock).mock
        .calls[0][0];
      const expiry2 = call.data.find(
        (d: any) => d.referenceId === '01KYK974T6',
      );
      const expiry3 = call.data.find(
        (d: any) => d.referenceId === '01KYMPFY5T',
      );
      expect(expiry2).toBeUndefined();
      expect(expiry3).toBeUndefined();

      expect(result.expiredDebitsInserted).toBe(2);
      expect(result.processedUsers).toBe(1);
    });

    it('should be idempotent: re-running after EXPIRED rows already exist produces no new rows', async () => {
      // Arrange — cron already ran and inserted EXPIRED -4 (for testing-2) and
      // EXPIRED -5 (for testing-expiry-1). A second run with the same asOf must
      // produce zero new rows — the EXPIRED DEBITs inflate totalDebits so the
      // bundles appear fully consumed.
      const asOf = new Date('2026-07-29T18:19:34Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: '01KWA3T18S',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-27T00:00:00Z'),
          createdAt: new Date('2026-06-29T16:36:11Z'),
        },
        {
          id: '01KYJC8NXH',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.ADMIN,
          expiresAt: new Date('2026-07-29T00:00:00Z'),
          createdAt: new Date('2026-07-27T18:09:18Z'),
        },
        // The 1 LIKE_USAGE debit
        {
          id: '01KWGS8GC7',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-07-02T06:46:32Z'),
        },
        // EXPIRED rows already written by the first cron run
        {
          id: '01KYQJFQT6',
          transactionType: CreditTransactionType.DEBIT,
          amount: 4,
          source: CreditSource.EXPIRED,
          referenceId: '01KWA3T18S',
          expiresAt: null,
          createdAt: new Date('2026-07-29T18:34:09Z'),
        },
        {
          id: '01KYQJFQT7',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.EXPIRED,
          referenceId: '01KYJC8NXH',
          expiresAt: null,
          createdAt: new Date('2026-07-29T18:34:09Z'),
        },
      ] as any);

      // Act
      const result = await service.expireCreditsForUsers([userId], asOf);

      // Assert — totalDebits = 1 + 4 + 5 = 10. Both bundles fully absorbed →
      // unusedAmount = 0 for each → no new EXPIRED rows inserted.
      expect(prisma.creditLedger.createMany).not.toHaveBeenCalled();
      expect(result.expiredDebitsInserted).toBe(0);
    });

    it('should consume closest-expiring credits first (FIFO), saving later bundle from expiration', async () => {
      // Arrange — two bundles, earlier one expires first. User spent 5 credits.
      // The 5 debits should be absorbed by the earliest-expiring bundle, so when
      // the cron runs, only the unused 5 from that bundle expire — not the later one.
      const now = new Date();
      const past = new Date(now.getTime() - 100000);
      const debitAt = new Date(now.getTime() - 50000);
      const soon = new Date(now.getTime() + 100000);
      const pastExpiry = new Date(now.getTime() - 1000);

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'admin-credit',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          expiresAt: soon,
          createdAt: past,
        },
        {
          id: 'purchase-credit',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          expiresAt: pastExpiry,
          createdAt: past,
        },
        {
          id: 'usage-debit',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          createdAt: debitAt,
        },
      ] as any);

      // Act
      await service.expireCreditsForUsers([userId], now);

      // Assert — only the earlier-expiring bundle (purchase-credit) gets an EXPIRED
      // row, with amount = 10 − 5 = 5. The admin-credit (expires in future) is untouched.
      expect(prisma.creditLedger.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({
            referenceId: 'purchase-credit',
            amount: 5,
          }),
        ]),
        skipDuplicates: true,
      });
      const call = (prisma.creditLedger.createMany as jest.Mock).mock
        .calls[0][0];
      const adminExp = call.data.find(
        (d: any) => d.referenceId === 'admin-credit',
      );
      expect(adminExp).toBeUndefined();
    });

    it('should expire credits with expiry before non-expiring credits, leaving non-expiring untouched', async () => {
      // Arrange — one expiring bundle fully covered by debits, one non-expiring bundle.
      // The debits absorb the expiring bundle entirely, so nothing expires.
      const now = new Date();
      const past = new Date(now.getTime() - 100000);
      const debitAt = new Date(now.getTime() - 50000);
      const pastExpiry = new Date(now.getTime() - 1000);

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'referral-credit',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          expiresAt: null,
          createdAt: past,
        },
        {
          id: 'purchase-credit',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          expiresAt: pastExpiry,
          createdAt: past,
        },
        {
          id: 'usage-debit',
          transactionType: CreditTransactionType.DEBIT,
          amount: 12,
          createdAt: debitAt,
        },
      ] as any);

      // Act
      const result = await service.expireCreditsForUsers([userId], now);

      // Assert — 12 debits cover the full purchase-credit (10) + 2 from referral.
      // purchase-credit expires with unusedAmount = 0 → no EXPIRED row.
      expect(prisma.creditLedger.createMany).not.toHaveBeenCalled();
      expect(result.expiredDebitsInserted).toBe(0);
    });

    it('should return actual inserted count from createMany when skipDuplicates skips existing rows', async () => {
      // Arrange
      const asOf = new Date('2026-07-29T18:19:34Z');
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bundle-1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          expiresAt: new Date('2026-07-27T00:00:00Z'),
          createdAt: new Date('2026-06-29T16:36:11Z'),
        },
        {
          id: 'bundle-2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          expiresAt: new Date('2026-07-28T00:00:00Z'),
          createdAt: new Date('2026-06-30T16:36:11Z'),
        },
      ] as any);
      prisma.creditLedger.createMany.mockResolvedValueOnce({ count: 1 });

      // Act
      const result = await service.expireCreditsForUsers([userId], asOf);

      // Assert
      expect(result.expiredDebitsInserted).toBe(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'audit.log',
        expect.objectContaining({
          actionType: 'CREDITS_EXPIRED',
          userId,
          actorType: 'SYSTEM',
          metadata: expect.objectContaining({
            expiredAmount: 10,
            bundleCount: 1,
          }),
        }),
      );
    });
  });

  describe('handleExpiryBatch', () => {
    it('should delegate to expireCreditsForUsers with the parsed asOf date', async () => {
      // Arrange
      const asOf = new Date();
      const payload = { userIds: [userId], asOf: asOf.toISOString() };

      prisma.creditLedger.findMany.mockResolvedValueOnce([]);

      // Act
      await service.handleExpiryBatch(payload);

      // Assert — findMany called once for the user's ledger
      expect(prisma.creditLedger.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.creditLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId } }),
      );
    });

    it('should process multiple users in a single batch', async () => {
      // Arrange — two users, each with a clean empty ledger
      const userId2 = 'user-id-456';
      const payload = {
        userIds: [userId, userId2],
        asOf: new Date().toISOString(),
      };

      // findMany called once per user
      prisma.creditLedger.findMany
        .mockResolvedValueOnce([]) // user 1
        .mockResolvedValueOnce([]); // user 2

      // Act
      await service.handleExpiryBatch(payload);

      // Assert — one ledger fetch per user
      expect(prisma.creditLedger.findMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('handleExpiryWarningBatch', () => {
    it('should dispatch BUNDLE_EXPIRY_WARNING with count, expiryDate, daysRemaining, and urgency', async () => {
      const asOf = new Date('2026-09-01T00:00:00Z');
      const expiringDate = new Date('2026-09-03T00:00:00Z'); // 2 days -> isUrgent = true

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'credit-1',
          userId,
          amount: 5,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.PURCHASE,
          expiresAt: expiringDate,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
      ] as never);

      await service.handleExpiryWarningBatch({
        userIds: [userId],
        asOf: asOf.toISOString(),
      });

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDIT_BUNDLE_EXPIRING_EVENT,
        expect.objectContaining({
          userId,
          count: 5,
          daysRemaining: 2,
          isUrgent: true,
          urgency: 'warning',
        }),
      );
    });

    it('should not dispatch warning when all credits in the warning window are already consumed', async () => {
      // Arrange
      const asOf = new Date('2026-09-01T00:00:00Z');
      const expiringDate = new Date('2026-09-05T00:00:00Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'credit-1',
          userId,
          amount: 10,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.PURCHASE,
          expiresAt: expiringDate,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'debit-1',
          userId,
          amount: 10,
          transactionType: CreditTransactionType.DEBIT,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-08-15T00:00:00Z'),
        },
      ] as never);

      // Act
      await service.handleExpiryWarningBatch({
        userIds: [userId],
        asOf: asOf.toISOString(),
      });

      // Assert
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('should exclude past EXPIRED debits and calculate correct remaining balance for upcoming bundle', async () => {
      // Arrange
      const asOf = new Date('2026-09-01T00:00:00Z');
      const pastExpiry = new Date('2026-08-15T00:00:00Z');
      const upcomingExpiry = new Date('2026-09-06T00:00:00Z'); // 5 days away

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'credit-past',
          userId,
          amount: 10,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.PURCHASE,
          expiresAt: pastExpiry,
          createdAt: new Date('2026-07-01T00:00:00Z'),
        },
        {
          id: 'debit-expired-cron',
          userId,
          amount: 10,
          transactionType: CreditTransactionType.DEBIT,
          source: CreditSource.EXPIRED,
          expiresAt: null,
          createdAt: new Date('2026-08-16T00:00:00Z'),
        },
        {
          id: 'credit-upcoming',
          userId,
          amount: 15,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.PURCHASE,
          expiresAt: upcomingExpiry,
          createdAt: new Date('2026-08-20T00:00:00Z'),
        },
        {
          id: 'debit-spend',
          userId,
          amount: 13,
          transactionType: CreditTransactionType.DEBIT,
          source: CreditSource.LIKE_USAGE,
          expiresAt: null,
          createdAt: new Date('2026-08-25T00:00:00Z'),
        },
      ] as never);

      // Act
      await service.handleExpiryWarningBatch({
        userIds: [userId],
        asOf: asOf.toISOString(),
      });

      // Assert:
      // Real spend of 13 happened on Aug 25 (AFTER the Aug 15 bundle already expired),
      // so all 13 must drain from the active Aug 20 bundle (15 - 13 = 2).
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDIT_BUNDLE_EXPIRING_EVENT,
        expect.objectContaining({
          userId,
          count: 2,
          daysRemaining: 5,
          isUrgent: false,
          urgency: 'info',
        }),
      );
    });

    it('should aggregate multiple bundles expiring on the same date within the warning window', async () => {
      // Arrange
      const asOf = new Date('2026-09-01T00:00:00Z');
      const sameDayExpiry = new Date('2026-09-05T00:00:00Z');

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bundle-1',
          userId,
          amount: 5,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.PURCHASE,
          expiresAt: sameDayExpiry,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'bundle-2',
          userId,
          amount: 10,
          transactionType: CreditTransactionType.CREDIT,
          source: CreditSource.BONUS,
          expiresAt: sameDayExpiry,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
      ] as never);

      // Act
      await service.handleExpiryWarningBatch({
        userIds: [userId],
        asOf: asOf.toISOString(),
      });

      // Assert — 5 + 10 = 15 total expiring on 2026-09-05
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CREDIT_BUNDLE_EXPIRING_EVENT,
        expect.objectContaining({
          userId,
          count: 15,
          expiryDate: '2026-09-05',
          daysRemaining: 4,
          isUrgent: false,
          urgency: 'info',
        }),
      );
    });

    it('should process user batch concurrently across chunks and return total warned users count', async () => {
      const asOf = new Date('2026-09-01T00:00:00Z');
      const expiringDate = new Date('2026-09-05T00:00:00Z');
      const userIds = Array.from({ length: 15 }, (_, i) => `user-${i + 1}`);

      // Mock findMany for all 15 users
      for (const uId of userIds) {
        prisma.creditLedger.findMany.mockResolvedValueOnce([
          {
            id: `credit-${uId}`,
            userId: uId,
            amount: 5,
            transactionType: CreditTransactionType.CREDIT,
            source: CreditSource.PURCHASE,
            expiresAt: expiringDate,
            createdAt: new Date('2026-08-01T00:00:00Z'),
          },
        ] as never);
      }

      await expect(
        service.handleExpiryWarningBatch({
          userIds,
          asOf: asOf.toISOString(),
        }),
      ).resolves.not.toThrow();

      expect(eventEmitter.emit).toHaveBeenCalledTimes(15);
    });
  });

  describe('revokeCreditsForPaymentEvent', () => {
    it('claws back 5 credits leaving balance 3 and 0 shortfall (5 existing + 5 bought - 2 used)', async () => {
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
        cb(prisma),
      );
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'c1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.BONUS,
          referenceId: null,
          expiresAt: null,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'c2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_2',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        {
          id: 'd1',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like_1',
          expiresAt: null,
          createdAt: new Date('2026-08-03T00:00:00Z'),
        },
        {
          id: 'd2',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like_2',
          expiresAt: null,
          createdAt: new Date('2026-08-04T00:00:00Z'),
        },
      ] as never);
      prisma.creditLedger.create.mockResolvedValueOnce({
        id: 'debit_revoke_1',
      } as never);

      const result = await service.revokeCreditsForPaymentEvent({
        userId,
        maxAmount: 5,
        source: CreditSource.CHARGEBACK,
        referenceId: 'tx_cb_1',
      });

      expect(result).toEqual({
        requestedAmount: 5,
        revokedAmount: 5,
        shortfall: 0,
        balanceAfter: 3,
        candidateVoidLikeIds: [],
      });
      expect(prisma.creditLedger.create).toHaveBeenCalledWith({
        data: {
          userId,
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.CHARGEBACK,
          referenceId: 'tx_cb_1',
        },
        select: { id: true },
      });
    });

    it('claws back 4 credits to 0 and identifies the 1 shortfall like (5 + 5 - 6 used)', async () => {
      (prisma.$transaction as jest.Mock).mockImplementation(async (cb) =>
        cb(prisma),
      );
      const usages = Array.from({ length: 6 }, (_, i) => ({
        id: `d_${i + 1}`,
        transactionType: CreditTransactionType.DEBIT,
        amount: 1,
        source: CreditSource.LIKE_USAGE,
        referenceId: `like_${i + 1}`,
        expiresAt: null,
        createdAt: new Date(`2026-08-0${i + 3}T00:00:00Z`),
      }));
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'c1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.BONUS,
          referenceId: null,
          expiresAt: null,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'c2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_2',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        ...usages,
      ] as never);
      prisma.creditLedger.create.mockResolvedValueOnce({
        id: 'debit_revoke_2',
      } as never);

      const result = await service.revokeCreditsForPaymentEvent({
        userId,
        maxAmount: 5,
        source: CreditSource.CHARGEBACK,
        referenceId: 'tx_cb_2',
      });

      expect(result).toEqual({
        requestedAmount: 5,
        revokedAmount: 4,
        shortfall: 1,
        balanceAfter: 0,
        candidateVoidLikeIds: ['like_6'],
        candidateVoidLikes: [
          { likeId: 'like_6', amount: 1 },
          { likeId: 'like_5', amount: 1 },
          { likeId: 'like_4', amount: 1 },
          { likeId: 'like_3', amount: 1 },
          { likeId: 'like_2', amount: 1 },
          { likeId: 'like_1', amount: 1 },
        ],
      });
    });

    it('skips DB debit when balance is already 0 and returns all shortfall candidate likes', async () => {
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'c1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 2,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_1',
          expiresAt: null,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'd1',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like_1',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        {
          id: 'd2',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like_2',
          expiresAt: null,
          createdAt: new Date('2026-08-03T00:00:00Z'),
        },
      ] as never);

      const result = await service.revokeCreditsForPaymentEvent(
        {
          userId,
          maxAmount: 2,
          source: CreditSource.CHARGEBACK,
          referenceId: 'tx_cb_3',
        },
        prisma,
      );

      expect(result).toEqual({
        requestedAmount: 2,
        revokedAmount: 0,
        shortfall: 2,
        balanceAfter: 0,
        candidateVoidLikeIds: ['like_2', 'like_1'],
        candidateVoidLikes: [
          { likeId: 'like_2', amount: 1 },
          { likeId: 'like_1', amount: 1 },
        ],
      });
      expect(prisma.creditLedger.create).not.toHaveBeenCalled();
    });
  });

  describe('restoreCreditsForDisputeWin', () => {
    it('grants permanent DISPUTE_REVERSAL credit entry', async () => {
      prisma.creditLedger.create.mockResolvedValueOnce({
        id: 'credit_restore_1',
      } as never);

      await service.restoreCreditsForDisputeWin(
        {
          userId,
          amount: 4,
          referenceId: 'disp_1',
        },
        prisma,
      );

      expect(prisma.creditLedger.create).toHaveBeenCalledWith({
        data: {
          userId,
          transactionType: CreditTransactionType.CREDIT,
          amount: 4,
          source: CreditSource.DISPUTE_REVERSAL,
          referenceId: 'disp_1',
          expiresAt: null,
        },
      });
    });

    it('is a no-op when restore amount is 0', async () => {
      const result = await service.restoreCreditsForDisputeWin(
        { userId, amount: 0, referenceId: 'disp_0' },
        prisma,
      );
      expect(result).toBeNull();
      expect(prisma.creditLedger.create).not.toHaveBeenCalled();
    });
  });

  describe('expired bundle phantom-sponge & order-scoped refund regressions', () => {
    it('does not let an expired Day 1-7 BONUS bundle absorb a Day 11 REFUND debit', async () => {
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bonus_old',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.BONUS,
          referenceId: null,
          expiresAt: new Date('2026-08-07T00:00:00Z'),
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'exp_old',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.EXPIRED,
          referenceId: 'bonus_old',
          expiresAt: null,
          createdAt: new Date('2026-08-07T01:00:00Z'),
        },
        {
          id: 'purchase_new',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_purchase_new',
          expiresAt: null,
          createdAt: new Date('2026-08-10T00:00:00Z'),
        },
        {
          id: 'refund_new',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.REFUND,
          referenceId: 'tx_refund_new',
          expiresAt: null,
          createdAt: new Date('2026-08-11T00:00:00Z'),
        },
      ] as never);

      const balance = await service.getBalance(userId);
      expect(balance).toBe(0);
    });

    it('caps REFUND clawback to the refunded order remaining bundle instead of draining newer unrelated purchases', async () => {
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'purchase_1',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_purchase_1',
          expiresAt: null,
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'spend_4',
          transactionType: CreditTransactionType.DEBIT,
          amount: 4,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like_bundle_1',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        {
          id: 'purchase_2',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_purchase_2',
          expiresAt: null,
          createdAt: new Date('2026-08-05T00:00:00Z'),
        },
      ] as never);
      prisma.creditLedger.create.mockResolvedValueOnce({
        id: 'debit_refund_scoped',
      } as never);

      const result = await service.revokeCreditsForPaymentEvent(
        {
          userId,
          maxAmount: 5,
          source: CreditSource.REFUND,
          referenceId: 'tx_refund_1',
          purchaseTransactionId: 'tx_purchase_1',
        },
        prisma,
      );

      expect(result.revokedAmount).toBe(1);
      expect(result.shortfall).toBe(4);
      expect(result.balanceAfter).toBe(5);
    });

    it('drains permanent PURCHASE buckets before expiring BONUS buckets on REFUND debits', async () => {
      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bonus_expiring',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.BONUS,
          referenceId: null,
          expiresAt: new Date('2026-08-20T00:00:00Z'),
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'purchase_perm',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_purchase_perm',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        {
          id: 'refund_perm',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.REFUND,
          referenceId: 'tx_refund_perm',
          expiresAt: null,
          createdAt: new Date('2026-08-03T00:00:00Z'),
        },
      ] as never);

      const expiring = await service.getExpiringCredits(
        userId,
        undefined,
        new Date('2026-08-10T00:00:00Z'),
      );
      expect(expiring).toEqual([
        {
          creditId: 'bonus_expiring',
          remainingBalance: 5,
          expiresAt: new Date('2026-08-20T00:00:00Z'),
        },
      ]);

      prisma.creditLedger.findMany.mockResolvedValueOnce([
        {
          id: 'bonus_expiring',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.BONUS,
          referenceId: null,
          expiresAt: new Date('2026-08-20T00:00:00Z'),
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'purchase_perm',
          transactionType: CreditTransactionType.CREDIT,
          amount: 5,
          source: CreditSource.PURCHASE,
          referenceId: 'tx_purchase_perm',
          expiresAt: null,
          createdAt: new Date('2026-08-02T00:00:00Z'),
        },
        {
          id: 'refund_perm',
          transactionType: CreditTransactionType.DEBIT,
          amount: 5,
          source: CreditSource.REFUND,
          referenceId: 'tx_refund_perm',
          expiresAt: null,
          createdAt: new Date('2026-08-03T00:00:00Z'),
        },
      ] as never);
      const afterBonusExpiry = await service.getExpiringCredits(
        userId,
        undefined,
        new Date('2026-08-21T00:00:00Z'),
      );
      expect(afterBonusExpiry).toEqual([]);
    });
  });

  describe('computeBalanceFromRows', () => {
    it('computes FIFO balance directly from pre-fetched ledger rows', () => {
      const asOf = new Date('2026-08-10T00:00:00Z');
      const balance = service.computeBalanceFromRows(
        [
          {
            id: 'c1',
            transactionType: CreditTransactionType.CREDIT,
            amount: 5,
            source: CreditSource.BONUS,
            referenceId: null,
            expiresAt: new Date('2026-08-05T00:00:00Z'),
            createdAt: new Date('2026-08-01T00:00:00Z'),
          },
          {
            id: 'c2',
            transactionType: CreditTransactionType.CREDIT,
            amount: 5,
            source: CreditSource.PURCHASE,
            referenceId: 'tx-1',
            expiresAt: null,
            createdAt: new Date('2026-08-02T00:00:00Z'),
          },
          {
            id: 'd1',
            transactionType: CreditTransactionType.DEBIT,
            amount: 1,
            source: CreditSource.LIKE_USAGE,
            referenceId: 'like-1',
            expiresAt: null,
            createdAt: new Date('2026-08-03T00:00:00Z'),
          },
        ],
        asOf,
      );

      expect(balance).toBe(5);
    });
  });
});
