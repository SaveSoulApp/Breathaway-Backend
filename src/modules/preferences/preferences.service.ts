import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConsentChannel, ConsentSource, Prisma } from '@prisma/client';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType } from '@modules/audit/dto';

import {
  ConsentLedgerQueryRequestDto,
  PaginatedConsentLedgerResponseDto,
  PreferencesResponseDto,
  UnsubscribeResponseDto,
  UpdatePreferencesRequestDto,
} from './dto';
import { UnsubscribeTokenService } from './unsubscribe-token.service';

/**
 * Manages user notification preference records, providing retrieval with
 * safe defaults and partial upsert updates across four communication channels.
 *
 * Preference records are expected to be created alongside the user account.
 * If a record is absent, `getPreferences` returns all-enabled defaults rather
 * than throwing, preventing a broken UX for edge-case users.
 */
@Injectable()
export class PreferencesService extends BaseService {
  /** All-channels-enabled fallback returned when no preference record exists for a user. */
  private readonly DEFAULT_PREFERENCES: PreferencesResponseDto = {
    pushEnabled: true,
    whatsappEnabled: true,
    smsEnabled: true,
    emailEnabled: true,
  };

  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    @Optional()
    private readonly unsubscribeTokenService?: UnsubscribeTokenService,
  ) {
    super(logger);
  }

  /**
   * Retrieves the user's notification preferences, falling back to all-channels-enabled defaults
   * if no preference record exists rather than surfacing an error.
   *
   * @param userId - ULID of the user whose preferences to retrieve.
   * @returns The persisted notification preference state, or system defaults if no record exists.
   */
  async getPreferences(userId: string): Promise<PreferencesResponseDto> {
    const ctx = { userId };
    this.logger.debug('Fetching notification preferences', {
      ...ctx,
      step: 'fetch',
    });

    const preferences = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });

    if (!preferences) {
      this.logger.debug(
        'Notification preferences not found, returning defaults',
        {
          ...ctx,
          step: 'fetch',
        },
      );
      return this.DEFAULT_PREFERENCES;
    }

    this.logger.debug('Notification preferences fetched successfully', {
      ...ctx,
      step: 'complete',
    });
    return preferences;
  }

  /**
   * Retrieves notification preferences for multiple users in bulk.
   * Users without a persisted preference record will default to having all channels enabled.
   *
   * @param userIds - Array of user ULIDs whose preferences to retrieve.
   * @returns A Map where the key is the userId and the value is their PreferencesResponseDto.
   */
  async getPreferencesMany(
    userIds: string[],
  ): Promise<Map<string, PreferencesResponseDto>> {
    const ctx = { userIdsCount: userIds?.length ?? 0 };
    this.logger.debug('Fetching bulk notification preferences', {
      ...ctx,
      step: 'fetch_many',
    });

    if (!userIds || userIds.length === 0) {
      return new Map();
    }

    const preferencesList = await this.prisma.notificationPreference.findMany({
      where: { userId: { in: userIds } },
    });

    const preferencesMap = new Map<string, PreferencesResponseDto>();

    // Populate with actual records
    for (const pref of preferencesList) {
      preferencesMap.set(pref.userId, pref);
    }

    // Fill in defaults for missing users
    for (const userId of userIds) {
      if (!preferencesMap.has(userId)) {
        preferencesMap.set(userId, this.DEFAULT_PREFERENCES);
      }
    }

    this.logger.debug('Bulk notification preferences fetched successfully', {
      ...ctx,
      step: 'complete',
    });
    return preferencesMap;
  }

  /**
   * Partially updates the user's notification preferences, appends delta records to the
   * immutable ConsentLedger for auditing/GDPR compliance, and emits a PREFERENCES_UPDATED audit event.
   *
   * Uses an upsert to handle users whose preference record was not pre-created at account setup.
   * Only fields explicitly included in `dto` are applied; unspecified fields default to `true`
   * on first creation and are left unchanged on subsequent updates.
   *
   * @param userId - ULID of the user whose preferences to update.
   * @param dto - Subset of notification channel toggles to apply.
   * @returns The fully updated notification preference state after the upsert.
   */
  async updatePreferences(
    userId: string,
    dto: UpdatePreferencesRequestDto,
  ): Promise<PreferencesResponseDto> {
    const ctx = { userId };
    this.logger.log('Notification preferences update started', {
      ...ctx,
      step: 'init',
    });

    try {
      const { updated, deltaEntries } = await this.prisma.$transaction(
        async (tx) => {
          const existing = await tx.notificationPreference.findUnique({
            where: { userId },
          });

          const ipAddress = this.cls?.get<string | undefined>('ipAddress');
          const userAgent = this.cls?.get<string | undefined>('userAgent');

          const channelConfigs: Array<{
            channel: ConsentChannel;
            incoming?: boolean;
            current: boolean;
          }> = [
            {
              channel: ConsentChannel.PUSH,
              incoming: dto.pushEnabled,
              current: existing ? existing.pushEnabled : true,
            },
            {
              channel: ConsentChannel.WHATSAPP,
              incoming: dto.whatsappEnabled,
              current: existing ? existing.whatsappEnabled : true,
            },
            {
              channel: ConsentChannel.SMS,
              incoming: dto.smsEnabled,
              current: existing ? existing.smsEnabled : true,
            },
            {
              channel: ConsentChannel.EMAIL,
              incoming: dto.emailEnabled,
              current: existing ? existing.emailEnabled : true,
            },
          ];

          const deltas: Prisma.ConsentLedgerCreateManyInput[] = [];
          for (const config of channelConfigs) {
            if (
              config.incoming !== undefined &&
              config.incoming !== config.current
            ) {
              deltas.push({
                userId,
                channel: config.channel,
                consentGranted: config.incoming,
                source: ConsentSource.USER_TOGGLE,
                ipAddress,
                userAgent,
              });
            }
          }

          const updatedPref = await tx.notificationPreference.upsert({
            where: { userId },
            update: {
              ...(dto.pushEnabled !== undefined && {
                pushEnabled: dto.pushEnabled,
              }),
              ...(dto.whatsappEnabled !== undefined && {
                whatsappEnabled: dto.whatsappEnabled,
              }),
              ...(dto.smsEnabled !== undefined && {
                smsEnabled: dto.smsEnabled,
              }),
              ...(dto.emailEnabled !== undefined && {
                emailEnabled: dto.emailEnabled,
              }),
            },
            create: {
              userId,
              pushEnabled: dto.pushEnabled ?? true,
              whatsappEnabled: dto.whatsappEnabled ?? true,
              smsEnabled: dto.smsEnabled ?? true,
              emailEnabled: dto.emailEnabled ?? true,
            },
          });

          if (deltas.length > 0) {
            await tx.consentLedger.createMany({
              data: deltas,
            });
          }

          return { updated: updatedPref, deltaEntries: deltas };
        },
      );

      this.logger.debug(
        'Preferences record upserted and consent delta persisted',
        {
          ...ctx,
          step: 'persist_preferences',
          deltasCount: deltaEntries.length,
        },
      );

      this.emitAuditLog({
        actionType: AuditActionType.PREFERENCES_UPDATED,
        userId: userId,
        metadata: {
          updatedCategories: Object.keys(dto),
          consentDeltas: deltaEntries.map((e) => ({
            channel: e.channel,
            consentGranted: e.consentGranted,
          })),
        },
      });

      this.logger.event(LOG_EVENT.PREFERENCES_UPDATED, {
        ...ctx,
      });
      return updated;
    } catch (error) {
      this.logger.error('Failed to update notification preferences', {
        ...ctx,
        step: 'persist_preferences',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Processes a public one-click email unsubscribe request using a signed HMAC token.
   *
   * Idempotently sets `emailEnabled = false`, records `ConsentSource.UNSUBSCRIBE_LINK` in
   * `ConsentLedger` only when transitioning from enabled to disabled, and emits an audit event.
   *
   * @param token - Signed compact unsubscribe token from email link or List-Unsubscribe header.
   * @returns Summary of the unsubscribe operation and resulting email preference state.
   */
  async unsubscribeEmailByToken(
    token: string,
  ): Promise<UnsubscribeResponseDto> {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new BadRequestException('Unsubscribe token is required');
    }

    if (!this.unsubscribeTokenService) {
      throw new InternalServerErrorException(
        'UnsubscribeTokenService is not available',
      );
    }

    const claims = this.unsubscribeTokenService.verifyToken(token);
    const userId = claims.sub;
    const ctx = { userId, source: ConsentSource.UNSUBSCRIBE_LINK };

    this.logger.log('One-click email unsubscribe started', {
      ...ctx,
      step: 'init',
    });

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, deletedAt: true },
    });

    if (!user || user.deletedAt) {
      this.logger.warn('Unsubscribe target user not found or deleted', {
        ...ctx,
        step: 'verify_user',
      });
      throw new NotFoundException('User account was not found');
    }

    try {
      const { wasEmailEnabled } = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.notificationPreference.findUnique({
          where: { userId },
        });

        const ipAddress = this.cls?.get<string | undefined>('ipAddress');
        const userAgent = this.cls?.get<string | undefined>('userAgent');
        const previouslyEnabled = existing ? existing.emailEnabled : true;

        await tx.notificationPreference.upsert({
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

        if (previouslyEnabled) {
          await tx.consentLedger.create({
            data: {
              userId,
              channel: ConsentChannel.EMAIL,
              consentGranted: false,
              source: ConsentSource.UNSUBSCRIBE_LINK,
              ipAddress,
              userAgent,
            },
          });
        }

        return { wasEmailEnabled: previouslyEnabled };
      });

      if (wasEmailEnabled) {
        this.emitAuditLog({
          actionType: AuditActionType.PREFERENCES_UPDATED,
          userId,
          metadata: {
            source: ConsentSource.UNSUBSCRIBE_LINK,
            updatedCategories: ['emailEnabled'],
            consentDeltas: [
              {
                channel: ConsentChannel.EMAIL,
                consentGranted: false,
              },
            ],
          },
        });

        this.logger.event(LOG_EVENT.PREFERENCES_UPDATED, {
          ...ctx,
        });
      }

      this.logger.log('One-click email unsubscribe completed', {
        ...ctx,
        alreadyUnsubscribed: !wasEmailEnabled,
        step: 'complete',
      });

      return {
        unsubscribed: true,
        channel: ConsentChannel.EMAIL,
        emailEnabled: false,
        alreadyUnsubscribed: !wasEmailEnabled,
        message: wasEmailEnabled
          ? 'You have been unsubscribed from BreathAway emails.'
          : 'You are already unsubscribed from BreathAway emails.',
      };
    } catch (error) {
      this.logger.error('Failed to process one-click email unsubscribe', {
        ...ctx,
        step: 'persist_unsubscribe',
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Retrieves paginated consent ledger history for a user, ordered from newest to oldest.
   *
   * @param userId - ULID of the user whose consent history to retrieve.
   * @param query - Pagination options (page, limit) and optional channel filter.
   * @returns Paginated list of consent grant and revocation events with metadata.
   */
  async getConsentHistory(
    userId: string,
    query?: ConsentLedgerQueryRequestDto,
  ): Promise<PaginatedConsentLedgerResponseDto> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 20));
    const skip = (page - 1) * limit;

    const where: Prisma.ConsentLedgerWhereInput = {
      userId,
      ...(query?.channel && { channel: query.channel }),
    };

    const ctx = { userId, page, limit, channel: query?.channel };
    this.logger.debug('Fetching consent ledger history', {
      ...ctx,
      step: 'fetch_consent_history',
    });

    const [total, data] = await Promise.all([
      this.prisma.consentLedger.count({ where }),
      this.prisma.consentLedger.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          channel: true,
          consentGranted: true,
          source: true,
          createdAt: true,
        },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    this.logger.debug('Consent ledger history fetched successfully', {
      ...ctx,
      step: 'complete',
      total,
      count: data.length,
    });

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    };
  }
}
