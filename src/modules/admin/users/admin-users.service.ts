import { BadRequestException, Injectable } from '@nestjs/common';
import { AuthCredentialType, IdentityType, Prisma } from '@prisma/client';
import { type CountryCode, getCountryCallingCode } from 'libphonenumber-js';

import { SortOrder } from '@common/enums';
import { DateUtil } from '@common/utils/date.utils';
import { serializeError } from '@common/utils/error.utils';
import { normalizeIdentityValue } from '@common/utils/identity.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';

import {
  AdminUsersQueryRequestDto,
  AdminUserListItemResponseDto,
  PaginatedAdminUsersResponseDto,
} from './dto';
import { AdminUserStatusFilter } from './enums';

interface EncryptedIdentityPayload {
  publicValueCiphertext: Uint8Array;
  publicValueIv: Uint8Array;
  publicValueTag: Uint8Array;
  publicValueWrappedKey: Uint8Array;
  publicValueKeyId: string;
}

const ADMIN_USER_LIST_SELECT = {
  id: true,
  createdAt: true,
  deletedAt: true,
  countryCode: true,
  profile: {
    select: {
      firstName: true,
      lastName: true,
    },
  },
  authCredentials: {
    where: {
      type: AuthCredentialType.PHONE,
    },
    orderBy: {
      createdAt: 'desc' as const,
    },
    select: {
      deletedAt: true,
      identity: {
        select: {
          publicValueCiphertext: true,
          publicValueIv: true,
          publicValueTag: true,
          publicValueWrappedKey: true,
          publicValueKeyId: true,
        },
      },
    },
  },
  identities: {
    where: {
      type: IdentityType.PHONE,
      isVerified: true,
      deletedAt: null,
    },
    orderBy: {
      createdAt: 'asc' as const,
    },
    take: 1,
    select: {
      publicValueCiphertext: true,
      publicValueIv: true,
      publicValueTag: true,
      publicValueWrappedKey: true,
      publicValueKeyId: true,
    },
  },
} satisfies Prisma.UserSelect;

type AdminUserRow = Prisma.UserGetPayload<{
  select: typeof ADMIN_USER_LIST_SELECT;
}>;

/**
 * Provides administrative read operations for listing, filtering, and searching
 * user accounts across active, soft-deleted, and incomplete lifecycle states.
 */
@Injectable()
export class AdminUsersService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
  ) {
    super(logger);
  }

  /**
   * Returns a paginated list of users with decrypted phone numbers, names, and join dates.
   *
   * Supports exact phone number lookup (via HMAC-SHA256 hash on `AuthCredential`/`Identity`),
   * last-4-digits suffix search (via `valueMasked`/`publicValueMasked`), country code,
   * user ID prefix, lifecycle status, and join-date range filters.
   *
   * @param query - Pagination, filtering, and sorting parameters.
   * @returns A paginated envelope of user summary rows.
   */
  async findAll(
    query: AdminUsersQueryRequestDto,
  ): Promise<PaginatedAdminUsersResponseDto> {
    const {
      page = 1,
      limit = 30,
      phoneNumber,
      phoneLast4,
      countryCode,
      userId,
      status = AdminUserStatusFilter.ALL,
      joinedFrom,
      joinedTo,
      sortOrder = SortOrder.DESC,
    } = query;

    const safeLimit = Math.min(100, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const skip = (safePage - 1) * safeLimit;

    const andFilters: Prisma.UserWhereInput[] = [];

    if (status === AdminUserStatusFilter.ACTIVE) {
      andFilters.push({ deletedAt: null });
    } else if (status === AdminUserStatusFilter.DELETED) {
      andFilters.push({ deletedAt: { not: null } });
    }

    if (userId) {
      andFilters.push({
        id: { startsWith: userId },
      });
    }

    if (joinedFrom || joinedTo) {
      const createdAtFilter: Prisma.DateTimeFilter = {};
      if (joinedFrom) {
        createdAtFilter.gte = this.parseDateBound(joinedFrom, 'start');
      }
      if (joinedTo) {
        createdAtFilter.lte = this.parseDateBound(joinedTo, 'end');
      }
      andFilters.push({ createdAt: createdAtFilter });
    }

    if (phoneNumber) {
      const candidateHashes = await this.buildPhoneLookupHashes(
        phoneNumber,
        countryCode,
      );
      if (candidateHashes.length === 0) {
        return this.emptyPage(safePage, safeLimit);
      }

      andFilters.push({
        OR: [
          {
            authCredentials: {
              some: {
                type: AuthCredentialType.PHONE,
                valueHash: { in: candidateHashes },
              },
            },
          },
          {
            identities: {
              some: {
                type: IdentityType.PHONE,
                publicValueHash: { in: candidateHashes },
              },
            },
          },
        ],
      });

      if (countryCode && phoneNumber.startsWith('+')) {
        andFilters.push({ countryCode: countryCode.toUpperCase() });
      }
    } else if (countryCode) {
      andFilters.push({ countryCode: countryCode.toUpperCase() });
    }

    if (phoneLast4) {
      andFilters.push({
        OR: [
          {
            authCredentials: {
              some: {
                type: AuthCredentialType.PHONE,
                valueMasked: { endsWith: phoneLast4 },
              },
            },
          },
          {
            identities: {
              some: {
                type: IdentityType.PHONE,
                publicValueMasked: { endsWith: phoneLast4 },
              },
            },
          },
        ],
      });
    }

    const where: Prisma.UserWhereInput =
      andFilters.length > 0 ? { AND: andFilters } : {};

    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: sortOrder },
        skip,
        take: safeLimit,
        select: ADMIN_USER_LIST_SELECT,
      }),
    ]);

    const data = await this.mapAndDecryptRows(rows);
    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

    return {
      data,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNext: safePage < totalPages,
        hasPrev: safePage > 1 && total > 0,
      },
    };
  }

  /**
   * Builds candidate HMAC-SHA256 digests for an exact phone number search.
   *
   * When `phoneNumber` omits a `+` prefix and `countryCode` is supplied, hashes both
   * `<callingCode><digits>` and raw `<digits>` so inputs with or without the dialing
   * prefix match deterministically.
   */
  private async buildPhoneLookupHashes(
    phoneNumber: string,
    countryCode?: string,
  ): Promise<Uint8Array<ArrayBuffer>[]> {
    const trimmed = phoneNumber.trim();
    const digits = normalizeIdentityValue(trimmed, IdentityType.PHONE);
    if (!digits) {
      return [];
    }

    const candidateDigits = new Set<string>([digits]);

    if (!trimmed.startsWith('+') && countryCode) {
      const callingCode = this.resolveCallingCode(countryCode);
      if (callingCode) {
        candidateDigits.add(`${callingCode}${digits}`);
      }
    }

    const hashes = await Promise.all(
      Array.from(candidateDigits).map((value) =>
        this.identityCryptoService.computeHash(value),
      ),
    );

    return hashes.map((h) => Uint8Array.from(h));
  }

  private parseDateBound(raw: string, bound: 'start' | 'end'): Date {
    const fieldName = bound === 'start' ? 'joinedFrom' : 'joinedTo';

    if (!raw.includes('T')) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        throw new BadRequestException(
          `Invalid ISO-8601 date provided for ${fieldName}`,
        );
      }

      const [year, month, day] = raw.split('-').map(Number);
      const parsed =
        bound === 'start'
          ? new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0))
          : new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));

      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
      ) {
        throw new BadRequestException(
          `Invalid ISO-8601 date provided for ${fieldName}`,
        );
      }

      return parsed;
    }

    const parsed = DateUtil.parse(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(
        `Invalid ISO-8601 date provided for ${fieldName}`,
      );
    }

    return parsed;
  }

  private resolveCallingCode(countryCode: string): string | null {
    try {
      return getCountryCallingCode(countryCode.toUpperCase() as CountryCode);
    } catch {
      return null;
    }
  }

  private async mapAndDecryptRows(
    rows: AdminUserRow[],
  ): Promise<AdminUserListItemResponseDto[]> {
    if (rows.length === 0) {
      return [];
    }

    const encryptedFirstNames = rows.map(
      (row) => row.profile?.firstName ?? null,
    );
    const encryptedLastNames = rows.map((row) => row.profile?.lastName ?? null);

    const [firstNames, lastNames, phoneNumbers] = await Promise.all([
      this.identityCryptoService.decryptBatch(
        encryptedFirstNames,
        CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
      ),
      this.identityCryptoService.decryptBatch(
        encryptedLastNames,
        CRYPTO_AAD.USER_PROFILE_LAST_NAME,
      ),
      Promise.all(rows.map((row) => this.decryptUserPhone(row))),
    ]);

    return rows.map((row, index) => ({
      id: row.id,
      phoneNumber: phoneNumbers[index] ?? null,
      firstName: firstNames[index] ?? null,
      lastName: lastNames[index] ?? null,
      joinedAt: row.createdAt,
      countryCode: row.countryCode,
      isDeleted: row.deletedAt !== null,
      deletedAt: row.deletedAt,
    }));
  }

  private async decryptUserPhone(row: AdminUserRow): Promise<string | null> {
    const activeCred = row.authCredentials.find(
      (cred) => cred.deletedAt === null && cred.identity,
    );
    const fallbackCred = row.authCredentials.find((cred) => cred.identity);
    const payload: EncryptedIdentityPayload | undefined =
      activeCred?.identity ??
      row.identities[0] ??
      fallbackCred?.identity ??
      undefined;

    if (!payload) {
      return null;
    }

    try {
      const decrypted =
        await this.identityCryptoService.decryptPublicValue(payload);
      return this.formatDecryptedPhone(decrypted);
    } catch (error) {
      this.logger.warn('Failed to decrypt phone number for admin user row', {
        userId: row.id,
        step: 'decrypt_user_phone',
        err: serializeError(error),
      });
      return null;
    }
  }

  private formatDecryptedPhone(raw: string | null | undefined): string | null {
    if (!raw) {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.startsWith('+')) {
      return trimmed;
    }
    return /^\d+$/.test(trimmed) ? `+${trimmed}` : trimmed;
  }

  private emptyPage(
    page: number,
    limit: number,
  ): PaginatedAdminUsersResponseDto {
    return {
      data: [],
      meta: {
        page,
        limit,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      },
    };
  }
}
