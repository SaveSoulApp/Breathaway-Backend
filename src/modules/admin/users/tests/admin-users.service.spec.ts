import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthCredentialType, IdentityType } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import { SortOrder } from '@common/enums';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';

import { AdminUsersService } from '../admin-users.service';
import { AdminUserStatusFilter } from '../enums';

const USER_1_ID = '01JQ8ZC5X9T7VBN3KDME4RGWF1';
const USER_2_ID = '01JQ8ZC5X9T7VBN3KDME4RGWF2';
const USER_3_ID = '01JQ8ZC5X9T7VBN3KDME4RGWF3';

const mockEncryptedIdentity = (tagSuffix: string) => ({
  publicValueCiphertext: Buffer.from(`cipher-${tagSuffix}`),
  publicValueIv: Buffer.from(`iv-${tagSuffix}`),
  publicValueTag: Buffer.from(`tag-${tagSuffix}`),
  publicValueWrappedKey: Buffer.from(`key-${tagSuffix}`),
  publicValueKeyId: 'key-v1',
});

describe('AdminUsersService', () => {
  let service: AdminUsersService;
  let prisma: MockPrismaService;
  let identityCryptoService: jest.Mocked<IdentityCryptoService>;

  const mockLogger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    event: jest.fn(),
  };

  beforeEach(async () => {
    prisma = createPrismaMock();

    const mockIdentityCrypto = {
      computeHash: jest
        .fn()
        .mockImplementation((val: string) =>
          Promise.resolve(Buffer.from(`hash:${val}`)),
        ),
      decryptBatch: jest
        .fn()
        .mockImplementation((values: (string | null | undefined)[]) =>
          Promise.resolve(
            values.map((v) => (v ? v.replace('enc:', '') : null)),
          ),
        ),
      decryptPublicValue: jest.fn().mockResolvedValue('919876543210'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminUsersService,
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: IdentityCryptoService, useValue: mockIdentityCrypto },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: ClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get(AdminUsersService);
    identityCryptoService = module.get(IdentityCryptoService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findAll', () => {
    it('returns paginated active, deleted, and incomplete users by default with decrypted fields', async () => {
      // Arrange
      const joined1 = new Date('2026-10-01T10:00:00.000Z');
      const joined2 = new Date('2026-09-15T08:00:00.000Z');
      const deleted2 = new Date('2026-10-10T12:00:00.000Z');
      const joined3 = new Date('2026-09-01T06:00:00.000Z');

      prisma.user.count.mockResolvedValue(3);
      prisma.user.findMany.mockResolvedValue([
        {
          id: USER_1_ID,
          createdAt: joined1,
          deletedAt: null,
          countryCode: 'IN',
          profile: { firstName: 'enc:Aarav', lastName: 'enc:Sharma' },
          authCredentials: [
            {
              deletedAt: null,
              identity: mockEncryptedIdentity('u1'),
            },
          ],
          identities: [],
        },
        {
          id: USER_2_ID,
          createdAt: joined2,
          deletedAt: deleted2,
          countryCode: 'US',
          profile: { firstName: 'enc:Maya', lastName: null },
          authCredentials: [
            {
              deletedAt: deleted2,
              identity: mockEncryptedIdentity('u2'),
            },
          ],
          identities: [],
        },
        {
          id: USER_3_ID,
          createdAt: joined3,
          deletedAt: null,
          countryCode: null,
          profile: null,
          authCredentials: [],
          identities: [],
        },
      ] as never);

      identityCryptoService.decryptPublicValue
        .mockResolvedValueOnce('919876543210')
        .mockResolvedValueOnce('+14155550199');

      // Act
      const result = await service.findAll({});

      // Assert
      expect(prisma.user.count).toHaveBeenCalledWith({ where: {} });
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          orderBy: { createdAt: SortOrder.DESC },
          skip: 0,
          take: 30,
        }),
      );
      expect(identityCryptoService.decryptBatch).toHaveBeenCalledWith(
        ['enc:Aarav', 'enc:Maya', null],
        CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      );
      expect(identityCryptoService.decryptBatch).toHaveBeenCalledWith(
        ['enc:Sharma', null, null],
        CRYPTO_AAD.USER_PROFILE_LAST_NAME,
      );
      expect(result).toEqual({
        data: [
          {
            id: USER_1_ID,
            phoneNumber: '+919876543210',
            firstName: 'Aarav',
            lastName: 'Sharma',
            joinedAt: joined1,
            countryCode: 'IN',
            isDeleted: false,
            deletedAt: null,
          },
          {
            id: USER_2_ID,
            phoneNumber: '+14155550199',
            firstName: 'Maya',
            lastName: null,
            joinedAt: joined2,
            countryCode: 'US',
            isDeleted: true,
            deletedAt: deleted2,
          },
          {
            id: USER_3_ID,
            phoneNumber: null,
            firstName: null,
            lastName: null,
            joinedAt: joined3,
            countryCode: null,
            isDeleted: false,
            deletedAt: null,
          },
        ],
        meta: {
          page: 1,
          limit: 30,
          total: 3,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      });
    });

    it('supports pagination with page 2 and limit 50', async () => {
      // Arrange
      prisma.user.count.mockResolvedValue(120);
      prisma.user.findMany.mockResolvedValue([]);

      // Act
      const result = await service.findAll({ page: 2, limit: 50 });

      // Assert
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 50,
          take: 50,
        }),
      );
      expect(result.meta).toEqual({
        page: 2,
        limit: 50,
        total: 120,
        totalPages: 3,
        hasNext: true,
        hasPrev: true,
      });
    });

    it('applies ACTIVE and DELETED status filters, userId prefix, countryCode, and date range', async () => {
      // Arrange
      prisma.user.count.mockResolvedValue(0);
      prisma.user.findMany.mockResolvedValue([]);

      // Act
      await service.findAll({
        status: AdminUserStatusFilter.DELETED,
        userId: '01JQ8Z',
        countryCode: 'IN',
        joinedFrom: '2026-09-01',
        joinedTo: '2026-09-30',
        sortOrder: SortOrder.ASC,
      });

      // Assert
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              { deletedAt: { not: null } },
              { id: { startsWith: '01JQ8Z' } },
              {
                createdAt: {
                  gte: new Date('2026-09-01T00:00:00.000Z'),
                  lte: new Date('2026-09-30T23:59:59.999Z'),
                },
              },
              { countryCode: 'IN' },
            ],
          },
          orderBy: { createdAt: SortOrder.ASC },
        }),
      );
    });

    it('hashes national phoneNumber with countryCode dialing prefix for exact lookup', async () => {
      // Arrange
      prisma.user.count.mockResolvedValue(0);
      prisma.user.findMany.mockResolvedValue([]);

      // Act
      await service.findAll({
        phoneNumber: '9876543210',
        countryCode: 'IN',
      });

      // Assert
      expect(identityCryptoService.computeHash).toHaveBeenCalledWith(
        '9876543210',
      );
      expect(identityCryptoService.computeHash).toHaveBeenCalledWith(
        '919876543210',
      );
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  {
                    authCredentials: {
                      some: {
                        type: AuthCredentialType.PHONE,
                        valueHash: {
                          in: [
                            Uint8Array.from(Buffer.from('hash:9876543210')),
                            Uint8Array.from(Buffer.from('hash:919876543210')),
                          ],
                        },
                      },
                    },
                  },
                  {
                    identities: {
                      some: {
                        type: IdentityType.PHONE,
                        publicValueHash: {
                          in: [
                            Uint8Array.from(Buffer.from('hash:9876543210')),
                            Uint8Array.from(Buffer.from('hash:919876543210')),
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        }),
      );
    });

    it('filters by phoneLast4 against masked AuthCredential and Identity columns', async () => {
      // Arrange
      prisma.user.count.mockResolvedValue(0);
      prisma.user.findMany.mockResolvedValue([]);

      // Act
      await service.findAll({ phoneLast4: '3210' });

      // Assert
      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  {
                    authCredentials: {
                      some: {
                        type: AuthCredentialType.PHONE,
                        valueMasked: { endsWith: '3210' },
                      },
                    },
                  },
                  {
                    identities: {
                      some: {
                        type: IdentityType.PHONE,
                        publicValueMasked: { endsWith: '3210' },
                      },
                    },
                  },
                ],
              },
            ],
          },
        }),
      );
    });

    it('falls back to null when phone decryption throws without failing the page', async () => {
      // Arrange
      const joined = new Date('2026-10-01T10:00:00.000Z');
      prisma.user.count.mockResolvedValue(1);
      prisma.user.findMany.mockResolvedValue([
        {
          id: USER_1_ID,
          createdAt: joined,
          deletedAt: null,
          countryCode: 'IN',
          profile: null,
          authCredentials: [],
          identities: [mockEncryptedIdentity('broken')],
        },
      ] as never);
      identityCryptoService.decryptPublicValue.mockRejectedValueOnce(
        new Error('KMS unwrap error'),
      );

      // Act
      const result = await service.findAll({});

      // Assert
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to decrypt phone number for admin user row',
        expect.objectContaining({
          userId: USER_1_ID,
          step: 'decrypt_user_phone',
        }),
      );
      expect(result.data[0].phoneNumber).toBeNull();
    });

    it('throws BadRequestException when an invalid ISO-8601 date string is provided', async () => {
      // Act & Assert
      await expect(service.findAll({ joinedFrom: '2026-09' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.findAll({ joinedTo: '2026-99-99' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
