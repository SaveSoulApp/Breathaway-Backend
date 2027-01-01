import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AuthCredentialType,
  IdentityType,
  SubscriptionStatus,
  UserStatus,
  WhatsAppDeliveryStatus,
} from '@prisma/client';

import { SortOrder } from '@common/enums';
import { serializeError } from '@common/utils/error.utils';
import { formatE164FromDigits } from '@common/utils/phone.utils';
import { BaseService } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';
import { LoggerService } from '@core/logger';
import { BigQueryAuditService } from '@infrastructure/bigquery/bigquery-audit.service';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { ChatsService } from '@modules/chats/chats.service';
import { CreditsService } from '@modules/credits/credits.service';

import {
  UserTimelineQueryRequestDto,
  UserTimelineResponseDto,
  UserTimelineSummaryDto,
} from './dto';
import { TimelineCategory } from './enums';
import { TimelineNode } from './interfaces';
import {
  applyDateBoundsToLifecycleNode,
  filterNodeBySearch,
  mapAuthAndAccountEvents,
  mapModerationAndCommsEvents,
  mapMonetizationEvents,
  mapProfileAndIdentityEvents,
  mapSocialAndChatEvents,
  sortTimelineNodes,
  TimelineAuthCredentialRecord,
  TimelineConsentLedgerRecord,
  TimelineCreditLedgerRecord,
  TimelineDeviceRecord,
  TimelineIdentityRecord,
  TimelineLegalConsentRecord,
  TimelineProfileRecord,
  TimelineSessionRecord,
  TimelineUserRecord,
} from './mappers';
import {
  BIGQUERY_TIMELINE_ACTION_TYPES,
  SourceOfTruthResolver,
} from './source-of-truth.resolver';

/**
 * Orchestrates the Admin Customer Journey Timeline endpoint (`POST /admin/users/:userId/timeline`).
 *
 * Queries PostgreSQL in bounded sequential chunks, fetches metadata-only chat milestones
 * from Supabase (`ChatsService`) and audit logs from BigQuery (`BigQueryAuditService`),
 * applies deterministic `SourceOfTruthResolver` rules to eliminate duplicates, and
 * returns a paginated, filterable, searchable, hierarchical timeline.
 */
@Injectable()
export class UserTimelineService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly identityCryptoService: IdentityCryptoService,
    private readonly creditsService: CreditsService,
    private readonly chatsService: ChatsService,
    private readonly bigQueryAuditService: BigQueryAuditService,
  ) {
    super(logger);
  }

  /**
   * Builds the chronological, hierarchical journey timeline for a customer.
   */
  async getUserTimeline(
    userId: string,
    query: UserTimelineQueryRequestDto,
  ): Promise<UserTimelineResponseDto> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 30));
    const sortOrder = query.sortOrder ?? SortOrder.DESC;
    const fromDate = query.from
      ? this.parseDateBound(query.from, 'start', 'from')
      : undefined;
    const toDate = query.to
      ? this.parseDateBound(query.to, 'end', 'to')
      : undefined;

    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException(
        'Filter "from" must be earlier than or equal to "to"',
      );
    }

    const categories = query.categories ?? [];
    const eventTypes = query.eventTypes ?? [];
    const actorTypes = query.actorTypes ?? [];
    const search = query.search?.trim() || null;
    const includeNotifications = query.includeNotifications ?? false;

    const activeCategories = new Set<TimelineCategory>(
      categories.length > 0 ? categories : Object.values(TimelineCategory),
    );

    // 1. Load core User + Profile + Identities + AuthCredentials + Active Subscription
    const userRow = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        countryCode: true,
        status: true,
        suspendedUntil: true,
        bannedAt: true,
        statusReason: true,
        createdAt: true,
        deletedAt: true,
        profile: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            gender: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        identities: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            type: true,
            publicValueHash: true,
            publicValueMasked: true,
            isVerified: true,
            verifiedAt: true,
            createdAt: true,
            deletedAt: true,
          },
        },
        authCredentials: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            type: true,
            valueHash: true,
            valueMasked: true,
            isPrimary: true,
            identityId: true,
            createdAt: true,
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
        subscriptions: {
          where: {
            status: {
              in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.GRACE_PERIOD],
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            storePlatform: true,
            expiresAt: true,
            autoRenewing: true,
            plan: { select: { name: true } },
          },
        },
      },
    });

    if (!userRow) {
      throw new NotFoundException(`User with ID "${userId}" not found`);
    }

    const userRecord: TimelineUserRecord = {
      id: userRow.id,
      countryCode: userRow.countryCode,
      status: userRow.status,
      suspendedUntil: userRow.suspendedUntil,
      bannedAt: userRow.bannedAt,
      statusReason: userRow.statusReason,
      createdAt: userRow.createdAt,
      deletedAt: userRow.deletedAt,
    };

    const profileRecord: TimelineProfileRecord | null = userRow.profile
      ? {
          id: userRow.profile.id,
          gender: userRow.profile.gender,
          createdAt: userRow.profile.createdAt,
          updatedAt: userRow.profile.updatedAt,
        }
      : null;

    const identities: TimelineIdentityRecord[] = userRow.identities.map(
      (i) => ({
        id: i.id,
        type: i.type,
        publicValueMasked: i.publicValueMasked,
        isVerified: i.isVerified,
        verifiedAt: i.verifiedAt,
        createdAt: i.createdAt,
        deletedAt: i.deletedAt,
      }),
    );

    const authCredentials: TimelineAuthCredentialRecord[] =
      userRow.authCredentials.map((c) => ({
        id: c.id,
        type: c.type,
        valueMasked: c.valueMasked,
        isPrimary: c.isPrimary,
        identityId: c.identityId,
        createdAt: c.createdAt,
        deletedAt: c.deletedAt,
      }));

    // Collect phone hashes (from Identities + AuthCredentials) for WhatsApp tracker & Block checks
    const userPhoneHashes = this.collectUserPhoneHashes(
      userRow.identities,
      userRow.authCredentials,
    );

    const needAuth = activeCategories.has(TimelineCategory.AUTH_AND_ACCOUNT);
    const needProfile = activeCategories.has(
      TimelineCategory.PROFILE_AND_IDENTITY,
    );
    const needMonetization = activeCategories.has(
      TimelineCategory.MONETIZATION,
    );
    const needLikesOrMatches = activeCategories.has(
      TimelineCategory.LIKES_AND_MATCHES,
    );
    const needChat = activeCategories.has(TimelineCategory.CHAT);
    const needBlocks = activeCategories.has(TimelineCategory.BLOCKS);
    const needModeration = activeCategories.has(
      TimelineCategory.MODERATION_AND_SAFETY,
    );
    const needComms = activeCategories.has(TimelineCategory.COMMUNICATIONS);
    const needBigQuery =
      needAuth ||
      needProfile ||
      needMonetization ||
      needLikesOrMatches ||
      needChat ||
      needBlocks ||
      needModeration;

    const dateFilter =
      fromDate || toDate
        ? {
            ...(fromDate && { gte: fromDate }),
            ...(toDate && { lte: toDate }),
          }
        : undefined;
    const toOnlyFilter = toDate ? { lte: toDate } : undefined;

    // 2. Bounded Chunk 1: Auth, Legal Consents, Devices, Consents, CreditLedger (full ledger for FIFO balance)
    const [legalConsents, devices, sessions, consents, creditLedger] =
      await Promise.all([
        needAuth
          ? this.prisma.userLegalConsent.findMany({
              where: {
                userId,
                ...(dateFilter && { acceptedAt: dateFilter }),
              },
              select: {
                id: true,
                documentType: true,
                version: true,
                context: true,
                platform: true,
                ipAddress: true,
                acceptedAt: true,
              },
              orderBy: { acceptedAt: 'desc' },
            })
          : Promise.resolve([] as TimelineLegalConsentRecord[]),
        needAuth
          ? this.prisma.device.findMany({
              where: {
                userId,
                ...(dateFilter && { createdAt: dateFilter }),
              },
              select: {
                id: true,
                platform: true,
                deviceId: true,
                appVersion: true,
                isActive: true,
                createdAt: true,
              },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([] as TimelineDeviceRecord[]),
        needAuth
          ? this.prisma.userSession.findMany({
              where: {
                userId,
                ...(dateFilter && { createdAt: dateFilter }),
              },
              select: {
                id: true,
                familyId: true,
                deviceId: true,
                ipAddress: true,
                userAgent: true,
                createdAt: true,
              },
              orderBy: { createdAt: 'asc' },
            })
          : Promise.resolve([] as TimelineSessionRecord[]),
        needProfile
          ? this.prisma.consentLedger.findMany({
              where: {
                userId,
                ...(dateFilter && { createdAt: dateFilter }),
              },
              select: {
                id: true,
                channel: true,
                consentGranted: true,
                source: true,
                ipAddress: true,
                createdAt: true,
              },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([] as TimelineConsentLedgerRecord[]),
        this.prisma.creditLedger.findMany({
          where: { userId },
          select: {
            id: true,
            transactionType: true,
            amount: true,
            source: true,
            referenceId: true,
            expiresAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

    const currentCreditBalance =
      this.creditsService.computeBalanceFromRows(creditLedger);

    // 3. Bounded Chunk 2: Monetization (Orders, Subscriptions, Standalone Transactions)
    const [paymentOrders, subscriptions, transactions] = needMonetization
      ? await Promise.all([
          this.prisma.paymentOrder.findMany({
            where: {
              userId,
              ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              ...(fromDate && {
                OR: [
                  { createdAt: { gte: fromDate } },
                  { updatedAt: { gte: fromDate } },
                ],
              }),
            },
            select: {
              id: true,
              planId: true,
              plan: { select: { id: true, name: true, creditsGranted: true } },
              amount: true,
              originalAmount: true,
              discountAmount: true,
              currency: true,
              countryCode: true,
              gateway: true,
              status: true,
              gatewayOrderId: true,
              transactionId: true,
              transaction: {
                select: {
                  id: true,
                  gatewayTransactionId: true,
                },
              },
              createdAt: true,
              updatedAt: true,
              events: {
                orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  eventType: true,
                  actorType: true,
                  actorId: true,
                  previousStatus: true,
                  newStatus: true,
                  gatewayEventId: true,
                  amount: true,
                  creditsDelta: true,
                  metadata: true,
                  occurredAt: true,
                  createdAt: true,
                  refundId: true,
                  disputeId: true,
                },
              },
              refunds: {
                select: {
                  id: true,
                  gatewayRefundId: true,
                  refundType: true,
                  amount: true,
                  currency: true,
                  creditsRevoked: true,
                  reason: true,
                  acquirerRef: true,
                  occurredAt: true,
                },
              },
              disputes: {
                select: {
                  id: true,
                  gatewayDisputeId: true,
                  disputeType: true,
                  status: true,
                  amount: true,
                  feeAmount: true,
                  currency: true,
                  reason: true,
                  creditsRequested: true,
                  creditsRevoked: true,
                  likesVoidedCount: true,
                  accountHeld: true,
                  openedAt: true,
                  respondBy: true,
                  closedAt: true,
                  resolutionSource: true,
                  resolvedBy: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.userSubscription.findMany({
            where: {
              userId,
              ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              ...(fromDate && {
                OR: [
                  { createdAt: { gte: fromDate } },
                  { updatedAt: { gte: fromDate } },
                ],
              }),
            },
            select: {
              id: true,
              planId: true,
              plan: { select: { id: true, name: true, creditsGranted: true } },
              status: true,
              storePlatform: true,
              storeTransactionId: true,
              pricePaid: true,
              currencyCode: true,
              countryCode: true,
              autoRenewing: true,
              cancelledAt: true,
              expiresAt: true,
              createdAt: true,
              updatedAt: true,
              events: {
                orderBy: { createdAt: 'asc' },
                select: {
                  id: true,
                  eventType: true,
                  storePlatform: true,
                  storeEventId: true,
                  createdAt: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.transaction.findMany({
            where: {
              userId,
              ...(dateFilter && { occurredAt: dateFilter }),
            },
            select: {
              id: true,
              gateway: true,
              gatewayTransactionId: true,
              type: true,
              status: true,
              channel: true,
              productId: true,
              creditsGranted: true,
              amount: true,
              currency: true,
              occurredAt: true,
              paymentOrder: { select: { id: true } },
            },
            orderBy: { occurredAt: 'desc' },
          }),
        ])
      : [[], [], []];

    // 4A. Bounded Chunk 3A: Social & Supabase Chat Metadata (<= 4 concurrent Prisma queries)
    const [sentLikes, receivedLikes, matches, blocks, chatResult] =
      await Promise.all([
        needLikesOrMatches || needMonetization
          ? this.prisma.like.findMany({
              where: {
                senderUserId: userId,
                ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              },
              select: {
                id: true,
                senderUserId: true,
                targetIdentityId: true,
                intent: true,
                status: true,
                notifyRecipientAnonymously: true,
                senderMaskedHint: true,
                createdAt: true,
                expiresAt: true,
                deletedAt: true,
                targetIdentity: {
                  select: {
                    id: true,
                    type: true,
                    publicValueMasked: true,
                    userId: true,
                  },
                },
              },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([]),
        needLikesOrMatches
          ? this.prisma.like.findMany({
              where: {
                targetIdentity: { userId },
                ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              },
              select: {
                id: true,
                senderUserId: true,
                targetIdentityId: true,
                intent: true,
                status: true,
                notifyRecipientAnonymously: true,
                senderMaskedHint: true,
                createdAt: true,
                expiresAt: true,
                deletedAt: true,
                targetIdentity: {
                  select: {
                    id: true,
                    type: true,
                    publicValueMasked: true,
                    userId: true,
                  },
                },
              },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([]),
        needLikesOrMatches || needChat
          ? this.prisma.match.findMany({
              where: {
                OR: [{ userOneId: userId }, { userTwoId: userId }],
                ...(toOnlyFilter && { matchedAt: toOnlyFilter }),
                ...(fromDate && {
                  OR: [
                    { matchedAt: { gte: fromDate } },
                    { updatedAt: { gte: fromDate } },
                    { deletedAt: { gte: fromDate } },
                  ],
                }),
              },
              select: {
                id: true,
                userOneId: true,
                userTwoId: true,
                likeOneId: true,
                likeTwoId: true,
                intentOne: true,
                intentTwo: true,
                userOneAcknowledgedAt: true,
                userTwoAcknowledgedAt: true,
                status: true,
                matchedAt: true,
                updatedAt: true,
                deletedAt: true,
              },
              orderBy: { matchedAt: 'desc' },
            })
          : Promise.resolve([]),
        needBlocks
          ? this.prisma.block.findMany({
              where: {
                OR: [
                  { blockerUserId: userId },
                  { blockedUserId: userId },
                  ...(userPhoneHashes.length > 0
                    ? [{ blockedPhoneHash: { in: userPhoneHashes } }]
                    : []),
                ],
                ...(toOnlyFilter && { createdAt: toOnlyFilter }),
                ...(fromDate && {
                  OR: [
                    { createdAt: { gte: fromDate } },
                    { deletedAt: { gte: fromDate } },
                  ],
                }),
              },
              select: {
                id: true,
                blockerUserId: true,
                blockedUserId: true,
                blockedPhoneHash: true,
                createdAt: true,
                deletedAt: true,
              },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([]),
        needChat || needLikesOrMatches
          ? this.chatsService.getChatTimelineMetadata(userId)
          : Promise.resolve({ rooms: [], status: 'ok' as const }),
      ]);

    // 4B. Bounded Chunk 3B: Moderation, Comms & BigQuery (<= 5 concurrent Prisma queries)
    const [
      submittedReports,
      receivedReports,
      whatsAppFailures,
      dsarExports,
      notifications,
      bigQueryResult,
    ] = await Promise.all([
      needModeration
        ? this.prisma.userReport.findMany({
            where: {
              reporterUserId: userId,
              ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              ...(fromDate && {
                OR: [
                  { createdAt: { gte: fromDate } },
                  { reviewedAt: { gte: fromDate } },
                ],
              }),
            },
            select: {
              id: true,
              reporterUserId: true,
              reportedUserId: true,
              roomId: true,
              messageId: true,
              reason: true,
              status: true,
              reviewedByAdminId: true,
              reviewNotes: true,
              reviewedAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve([]),
      needModeration
        ? this.prisma.userReport.findMany({
            where: {
              reportedUserId: userId,
              ...(toOnlyFilter && { createdAt: toOnlyFilter }),
              ...(fromDate && {
                OR: [
                  { createdAt: { gte: fromDate } },
                  { reviewedAt: { gte: fromDate } },
                ],
              }),
            },
            select: {
              id: true,
              reporterUserId: true,
              reportedUserId: true,
              roomId: true,
              messageId: true,
              reason: true,
              status: true,
              reviewedByAdminId: true,
              reviewNotes: true,
              reviewedAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve([]),
      needComms
        ? this.prisma.whatsAppDeliveryTracker.findMany({
            where: {
              AND: [
                {
                  OR: [
                    { userId },
                    ...(userPhoneHashes.length > 0
                      ? [{ recipientPhoneHash: { in: userPhoneHashes } }]
                      : []),
                  ],
                },
                {
                  OR: [
                    { status: WhatsAppDeliveryStatus.EXHAUSTED },
                    { lastErrorCode: { not: null } },
                  ],
                },
                ...(toOnlyFilter ? [{ createdAt: toOnlyFilter }] : []),
                ...(fromDate
                  ? [
                      {
                        OR: [
                          { createdAt: { gte: fromDate } },
                          { updatedAt: { gte: fromDate } },
                        ],
                      },
                    ]
                  : []),
              ],
            },
            select: {
              id: true,
              notificationType: true,
              status: true,
              lastErrorCode: true,
              lastErrorMessage: true,
              retryCount: true,
              lastSentAt: true,
              createdAt: true,
              updatedAt: true,
            },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve([]),
      needModeration
        ? this.prisma.dsarExport.findMany({
            where: {
              userId,
              ...(toOnlyFilter && { requestedAt: toOnlyFilter }),
              ...(fromDate && {
                OR: [
                  { requestedAt: { gte: fromDate } },
                  { completedAt: { gte: fromDate } },
                ],
              }),
            },
            select: {
              id: true,
              status: true,
              errorMessage: true,
              requestedAt: true,
              completedAt: true,
            },
            orderBy: { requestedAt: 'desc' },
          })
        : Promise.resolve([]),
      needComms && includeNotifications
        ? this.prisma.notification.findMany({
            where: {
              userId,
              ...(dateFilter && { createdAt: dateFilter }),
            },
            select: {
              id: true,
              type: true,
              category: true,
              title: true,
              isRead: true,
              readAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 250,
          })
        : Promise.resolve([]),
      needBigQuery
        ? this.bigQueryAuditService.queryUserAuditLogsWithStatus({
            userId,
            from: fromDate,
            to: toDate,
            actionTypes: BIGQUERY_TIMELINE_ACTION_TYPES,
            limit: 1000,
          })
        : Promise.resolve({ rows: [], status: 'ok' as const }),
    ]);

    const disputeHoldOpenedAt = await this.resolveDisputeHoldOpenedAt(
      userId,
      userRecord.status,
      paymentOrders,
    );

    // 5. Build userSummary header
    const userSummary = await this.buildUserSummary({
      userRow,
      currentCreditBalance,
    });

    // 6. Map domain records into TimelineNodes
    const now = new Date();
    const fallbackSessions = sessions.filter((s) =>
      SourceOfTruthResolver.shouldIncludeSessionFallback(
        s.createdAt,
        bigQueryResult.status,
        now,
      ),
    );

    const knownLikeIds = new Set(sentLikes.map((l) => l.id));
    const creditLedgerRecords: TimelineCreditLedgerRecord[] = creditLedger;

    const baseNodes: TimelineNode[] = [
      ...(needAuth
        ? mapAuthAndAccountEvents({
            user: userRecord,
            legalConsents,
            devices,
            fallbackSessions,
          })
        : []),
      ...(needProfile
        ? mapProfileAndIdentityEvents({
            profile: profileRecord,
            identities,
            authCredentials,
            consents,
          })
        : []),
      ...(needMonetization
        ? mapMonetizationEvents({
            paymentOrders,
            subscriptions: subscriptions.map((sub) => ({
              ...sub,
              pricePaid: sub.pricePaid !== null ? Number(sub.pricePaid) : null,
            })),
            transactions: transactions.map((tx) => ({
              ...tx,
              amount: tx.amount !== null ? Number(tx.amount) : null,
            })),
            creditLedger: creditLedgerRecords,
            knownLikeIds,
          })
        : []),
      ...(needLikesOrMatches || needChat || needBlocks
        ? mapSocialAndChatEvents({
            userId,
            sentLikes: needLikesOrMatches ? sentLikes : [],
            receivedLikes: needLikesOrMatches ? receivedLikes : [],
            matches: needLikesOrMatches || needChat ? matches : [],
            blocks: needBlocks ? blocks : [],
            chatRooms: chatResult.rooms,
            creditLedger: creditLedgerRecords,
            now,
          })
        : []),
      ...(needModeration || needComms
        ? mapModerationAndCommsEvents({
            userId,
            submittedReports: needModeration ? submittedReports : [],
            receivedReports: needModeration ? receivedReports : [],
            whatsAppFailures: needComms ? whatsAppFailures : [],
            dsarExports: needModeration ? dsarExports : [],
            notifications:
              needComms && includeNotifications ? notifications : [],
          })
        : []),
    ];

    // 7. Merge BigQuery audit logs via explicit Source-of-Truth matrix
    const parsedBigQueryRows = SourceOfTruthResolver.parseBigQueryRows(
      bigQueryResult.rows,
    );
    const mergedNodes = SourceOfTruthResolver.resolveAndMerge(
      baseNodes,
      parsedBigQueryRows,
      {
        user: userRecord,
        profile: profileRecord,
        identities,
        authCredentials,
        consents,
        sentLikes,
        matches,
        blocks,
        disputeHoldOpenedAt,
        bigQueryStatus: bigQueryResult.status,
        now,
      },
    );

    // 8. Apply Date Bounds, Category/EventType/ActorType filters (with child promotion), and Search
    const filteredNodes = this.applyFiltersAndSearch(mergedNodes, {
      fromDate,
      toDate,
      categories,
      eventTypes,
      actorTypes,
      search,
    });

    // 9. Sort & Paginate
    const sorted = sortTimelineNodes(filteredNodes, sortOrder);
    const total = sorted.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const skip = (page - 1) * limit;
    const pagedData = sorted.slice(skip, skip + limit);

    return {
      userSummary,
      sourcesStatus: {
        postgres: 'ok',
        supabase: chatResult.status,
        bigquery: bigQueryResult.status,
      },
      appliedFilters: {
        sortOrder,
        from: fromDate?.toISOString() ?? null,
        to: toDate?.toISOString() ?? null,
        categories,
        eventTypes,
        actorTypes,
        search,
        includeNotifications,
      },
      data: pagedData,
      meta: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1 && total > 0,
      },
    };
  }

  private applyFiltersAndSearch(
    nodes: TimelineNode[],
    filters: {
      fromDate?: Date;
      toDate?: Date;
      categories: TimelineCategory[];
      eventTypes: string[];
      actorTypes: string[];
      search: string | null;
    },
  ): TimelineNode[] {
    const { fromDate, toDate, categories, eventTypes, actorTypes, search } =
      filters;
    const categorySet = new Set(categories);
    const eventTypeSet = new Set(eventTypes);
    const actorTypeSet = new Set(actorTypes);
    const searchLower = search ? search.toLowerCase() : null;

    const result: TimelineNode[] = [];

    for (const rawNode of nodes) {
      const dateFiltered = applyDateBoundsToLifecycleNode(
        rawNode,
        fromDate,
        toDate,
      );
      if (!dateFiltered) {
        continue;
      }

      const matchesParent =
        (categorySet.size === 0 || categorySet.has(dateFiltered.category)) &&
        (eventTypeSet.size === 0 || eventTypeSet.has(dateFiltered.eventType)) &&
        (actorTypeSet.size === 0 || actorTypeSet.has(dateFiltered.actorType));

      if (matchesParent) {
        const filteredChildren =
          eventTypeSet.size === 0 && actorTypeSet.size === 0
            ? dateFiltered.children
            : dateFiltered.children.filter(
                (c) =>
                  (categorySet.size === 0 || categorySet.has(c.category)) &&
                  (eventTypeSet.size === 0 || eventTypeSet.has(c.eventType)) &&
                  (actorTypeSet.size === 0 || actorTypeSet.has(c.actorType)),
              );

        const candidate: TimelineNode = {
          ...dateFiltered,
          children: filteredChildren,
        };

        if (searchLower) {
          const matched = filterNodeBySearch(candidate, searchLower);
          if (matched) {
            result.push(matched);
          }
        } else {
          result.push(candidate);
        }
      } else {
        // Promote matching child events when parent doesn't match (e.g. filtering strictly for CHAT or ADMIN)
        const matchingChildren = dateFiltered.children.filter(
          (c) =>
            (categorySet.size === 0 || categorySet.has(c.category)) &&
            (eventTypeSet.size === 0 || eventTypeSet.has(c.eventType)) &&
            (actorTypeSet.size === 0 || actorTypeSet.has(c.actorType)),
        );
        for (const child of matchingChildren) {
          if (searchLower) {
            const matched = filterNodeBySearch(child, searchLower);
            if (matched) {
              result.push(matched);
            }
          } else {
            result.push(child);
          }
        }
      }
    }

    return result;
  }

  private async resolveDisputeHoldOpenedAt(
    userId: string,
    status: UserStatus,
    paymentOrders: Array<{
      disputes: Array<{ accountHeld: boolean; openedAt: Date }>;
    }>,
  ): Promise<Date | null> {
    if (status !== UserStatus.SUSPENDED) {
      return null;
    }

    const heldDisputes = paymentOrders
      .flatMap((o) => o.disputes)
      .filter((d) => d.accountHeld)
      .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime());

    if (heldDisputes.length > 0) {
      return heldDisputes[0].openedAt;
    }

    const fallbackDispute = await this.prisma.paymentDispute.findFirst({
      where: { userId, accountHeld: true },
      orderBy: { openedAt: 'desc' },
      select: { openedAt: true },
    });

    return fallbackDispute?.openedAt ?? null;
  }

  private collectUserPhoneHashes(
    identities: Array<{ type: IdentityType; publicValueHash: Uint8Array }>,
    credentials: Array<{ type: AuthCredentialType; valueHash: Uint8Array }>,
  ): Uint8Array<ArrayBuffer>[] {
    const dedup = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const id of identities) {
      if (id.type === IdentityType.PHONE) {
        const buf = Uint8Array.from(id.publicValueHash);
        dedup.set(Buffer.from(buf).toString('hex'), buf);
      }
    }
    for (const cred of credentials) {
      if (cred.type === AuthCredentialType.PHONE) {
        const buf = Uint8Array.from(cred.valueHash);
        dedup.set(Buffer.from(buf).toString('hex'), buf);
      }
    }
    return Array.from(dedup.values());
  }

  private async buildUserSummary(params: {
    userRow: {
      id: string;
      countryCode: string | null;
      status: TimelineUserRecord['status'];
      suspendedUntil: Date | null;
      bannedAt: Date | null;
      statusReason: string | null;
      createdAt: Date;
      deletedAt: Date | null;
      profile: {
        firstName: string;
        lastName: string | null;
      } | null;
      identities: Array<{
        id: string;
        type: IdentityType;
        publicValueMasked: string | null;
        isVerified: boolean;
        verifiedAt: Date | null;
        createdAt: Date;
        deletedAt: Date | null;
      }>;
      authCredentials: Array<{
        type: AuthCredentialType;
        identity: {
          publicValueCiphertext: Uint8Array;
          publicValueIv: Uint8Array;
          publicValueTag: Uint8Array;
          publicValueWrappedKey: Uint8Array;
          publicValueKeyId: string;
        };
      }>;
      subscriptions: Array<{
        id: string;
        status: SubscriptionStatus;
        storePlatform: 'APPLE' | 'GOOGLE';
        expiresAt: Date;
        autoRenewing: boolean;
        plan: { name: string };
      }>;
    };
    currentCreditBalance: number;
  }): Promise<UserTimelineSummaryDto> {
    const { userRow, currentCreditBalance } = params;

    let firstName: string | null = null;
    let lastName: string | null = null;
    let phoneNumber: string | null = null;

    if (userRow.profile) {
      [firstName, lastName] = await Promise.all([
        this.safeDecryptProfileText(
          userRow.profile.firstName,
          CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
          userRow.id,
        ),
        this.safeDecryptProfileText(
          userRow.profile.lastName,
          CRYPTO_AAD.USER_PROFILE_LAST_NAME,
          userRow.id,
        ),
      ]);
    }

    const phoneCred = userRow.authCredentials.find(
      (c) => c.type === AuthCredentialType.PHONE,
    );
    if (phoneCred?.identity) {
      try {
        const digits = await this.identityCryptoService.decryptPublicValue({
          publicValueCiphertext: phoneCred.identity.publicValueCiphertext,
          publicValueIv: phoneCred.identity.publicValueIv,
          publicValueTag: phoneCred.identity.publicValueTag,
          publicValueWrappedKey: phoneCred.identity.publicValueWrappedKey,
          publicValueKeyId: phoneCred.identity.publicValueKeyId,
        });
        phoneNumber = formatE164FromDigits(digits);
      } catch (err: unknown) {
        this.logger.warn('Failed to decrypt user phone for timeline summary', {
          userId: userRow.id,
          step: 'decrypt_summary_phone',
          err: serializeError(err),
        });
      }
    }

    const activeSub = userRow.subscriptions[0] ?? null;

    return {
      userId: userRow.id,
      firstName,
      lastName,
      phoneNumber,
      countryCode: userRow.countryCode,
      status: userRow.status,
      suspendedUntil: userRow.suspendedUntil,
      bannedAt: userRow.bannedAt,
      statusReason: userRow.statusReason,
      isDeleted: userRow.deletedAt !== null,
      createdAt: userRow.createdAt,
      deletedAt: userRow.deletedAt,
      currentCreditBalance,
      activeSubscription: activeSub
        ? {
            id: activeSub.id,
            planName: activeSub.plan.name,
            status: activeSub.status,
            storePlatform: activeSub.storePlatform,
            expiresAt: activeSub.expiresAt,
            autoRenewing: activeSub.autoRenewing,
          }
        : null,
      linkedIdentities: userRow.identities.map((id) => ({
        id: id.id,
        type: id.type,
        maskedValue: id.publicValueMasked,
        isVerified: id.isVerified,
        verifiedAt: id.verifiedAt,
        createdAt: id.createdAt,
        deletedAt: id.deletedAt,
      })),
    };
  }

  private async safeDecryptProfileText(
    encryptedValue: string | null,
    aad: string,
    userId: string,
  ): Promise<string | null> {
    if (!encryptedValue) {
      return null;
    }
    try {
      return await this.identityCryptoService.decryptText(encryptedValue, aad);
    } catch (err: unknown) {
      this.logger.warn('Failed to decrypt profile text for timeline summary', {
        userId,
        step: 'decrypt_summary_profile',
        err: serializeError(err),
      });
      return null;
    }
  }

  private parseDateBound(
    raw: string,
    bound: 'start' | 'end',
    fieldName: string,
  ): Date {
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
          `Invalid calendar date provided for ${fieldName}`,
        );
      }
      return parsed;
    }

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(
        `Invalid ISO-8601 timestamp provided for ${fieldName}`,
      );
    }
    return parsed;
  }
}
