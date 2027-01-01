import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditSource,
  CurrencyCode,
  Prisma,
  StorePlatform,
  SubscriptionEventType,
  SubscriptionStatus,
} from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';
import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  enqueuePostCommit,
  runInTransactionWithPostCommit,
} from '@infrastructure/database/transaction.utils';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';
import { CreditsService } from '@modules/credits/credits.service';

import {
  InvalidAppleJwsException,
  InvalidGooglePurchaseException,
  InvalidSubscriptionDatesException,
  SubscriptionNotFoundException,
} from '../application/exceptions';
import { VerifyPurchaseRequestDto } from '../dto';
import { AppleSubscriptionService } from './apple-subscription.service';
import {
  GooglePurchaseDetails,
  GoogleSubscriptionService,
} from './google-subscription.service';
import { SubscriptionPlansService } from './subscription-plans.service';

interface InitialPurchaseParams {
  userId: string;
  storePlatform: StorePlatform;
  storeTransactionId: string;
  storeProductId: string;
  purchaseDate: Date;
  expiresDate: Date;
  currencyCode?: CurrencyCode;
  pricePaid?: number;
  countryCode?: string;
  storeEventId?: string;
  rawPayload?: Record<string, unknown>;
}

interface RenewalParams {
  storeTransactionId: string;
  storePlatform: StorePlatform;
  newPeriodStart: Date;
  newPeriodEnd: Date;
  rawPayload?: Record<string, unknown>;
  storeEventId?: string;
}

interface CancellationParams {
  storeTransactionId: string;
  storePlatform: StorePlatform;
  rawPayload?: Record<string, unknown>;
  storeEventId?: string;
}

interface GracePeriodParams {
  storeTransactionId: string;
  storePlatform: StorePlatform;
  rawPayload?: Record<string, unknown>;
  storeEventId?: string;
}

interface BillingRecoveryParams {
  storeTransactionId: string;
  storePlatform: StorePlatform;
  newPeriodEnd: Date;
  rawPayload?: Record<string, unknown>;
  storeEventId?: string;
}

interface RevocationParams {
  storeTransactionId: string;
  storePlatform: StorePlatform;
  rawPayload?: Record<string, unknown>;
  storeEventId?: string;
}

interface LogEventParams {
  subscriptionId: string;
  eventType: SubscriptionEventType;
  storePlatform: StorePlatform;
  storeEventId?: string;
  rawPayload?: Record<string, unknown>;
}

/**
 * Core coordinator of the subscription/billing domain.
 *
 * Exposes methods to query subscription history, process client-initiated purchases,
 * and handle store webhooks (Apple and Google) to drive the subscription lifecycle state machine.
 */
@Injectable()
export class SubscriptionsService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
    private readonly subscriptionPlansService: SubscriptionPlansService,
    private readonly creditsService: CreditsService,
    private readonly appleSubscriptionService: AppleSubscriptionService,
    private readonly googleSubscriptionService: GoogleSubscriptionService,
    private readonly configService: ConfigService,
  ) {
    super(logger);
  }

  /**
   * Retrieves the currently active or grace-period subscription for a user.
   *
   * Reconciles multiple active plans by returning the newest one if multiple exist.
   *
   * @param userId - ULID of the user.
   * @returns The active subscription along with its plan details, or null if none exists.
   */
  async getActiveSubscription(userId: string) {
    const subscription = await this.prisma.userSubscription.findFirst({
      where: {
        userId,
        status: {
          in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.GRACE_PERIOD],
        },
      },
      include: {
        plan: {
          include: {
            prices: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return subscription;
  }

  /**
   * Fetches the subscription history for a user, ordered newest first.
   *
   * @param userId - ULID of the user.
   * @param page - 1-based page number (defaults to 1).
   * @param limit - Number of records per page; clamped to `1..50` (defaults to 20).
   * @returns Array of subscription history records with plan details and latest event summaries.
   */
  async getSubscriptionHistory(userId: string, page = 1, limit = 20) {
    const safeLimit = Math.min(50, Math.max(1, limit));
    const safePage = Math.max(1, page);
    const history = await this.prisma.userSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      // Use select instead of include to avoid fetching every column on related rows.
      select: {
        id: true,
        status: true,
        storePlatform: true,
        storeTransactionId: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        expiresAt: true,
        autoRenewing: true,
        cancelledAt: true,
        createdAt: true,
        updatedAt: true,
        plan: {
          select: {
            id: true,
            name: true,
            slug: true,
            creditsGranted: true,
            validityDays: true,
            trialDurationDays: true,
          },
        },
        events: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            eventType: true,
            storePlatform: true,
            storeEventId: true,
            createdAt: true,
          },
        },
      },
    });

    return history;
  }

  // Client-initiated purchase verification (C1 fix)
  // ──────────────────────────────────────────────

  /**
   * Processes a client-initiated in-app purchase and provisions the subscription.
   *
   * Enforces cryptographic signature verification for Apple StoreKit 2 transactions
   * and server-to-server authoritative verification against Google Play Developer API
   * before persisting any subscription or granting credits.
   *
   * Implements strict idempotency to return the existing record if the purchase
   * was already processed for this user, and prevents cross-account token replay.
   *
   * @param userId - ID of the authenticated user.
   * @param dto - Token and product details from the client SDK.
   * @returns The newly created or existing user subscription.
   * @throws {InvalidAppleJwsException} When Apple JWS verification or claims validation fails.
   * @throws {InvalidGooglePurchaseException} When Google Play purchase verification fails.
   * @throws {ConflictException} When the purchase is already claimed by another user account.
   * @throws {InvalidSubscriptionDatesException} When expiration date precedes purchase date.
   */
  async verifyAndCreateSubscription(
    userId: string,
    dto: VerifyPurchaseRequestDto,
  ) {
    let storeTransactionId: string;
    let storeProductId: string;
    let purchaseDate: Date;
    let expiresDate: Date;
    let currencyCode: CurrencyCode | undefined;
    let pricePaid: number | undefined;
    let countryCode: string | undefined;
    let storeEventId: string | undefined;
    let rawPayload: Record<string, unknown> | undefined;

    if (dto.storePlatform === StorePlatform.APPLE) {
      if (!dto.signedTransactionInfo) {
        this.logger.warn(
          'Client purchase verification failed: missing signedTransactionInfo for Apple platform',
          { userId, step: 'validate_payload' },
        );
        throw new InvalidAppleJwsException(
          'signedTransactionInfo (StoreKit 2 JWS token) is required for Apple purchases',
        );
      }

      const txInfo = this.appleSubscriptionService.verifyAndDecodeTransaction(
        dto.signedTransactionInfo,
      );

      storeTransactionId = txInfo.originalTransactionId;
      storeProductId = txInfo.productId;
      purchaseDate = new Date(txInfo.purchaseDate);
      expiresDate = new Date(txInfo.expiresDate);
      currencyCode = txInfo.currency
        ? (txInfo.currency as CurrencyCode)
        : undefined;
      pricePaid = txInfo.price ? txInfo.price / 1000 : undefined;
      countryCode = txInfo.storefront;
      storeEventId = txInfo.transactionId;
      rawPayload = txInfo as unknown as Record<string, unknown>;
    } else {
      // StorePlatform.GOOGLE
      if (!dto.purchaseToken) {
        this.logger.warn(
          'Client purchase verification failed: missing purchaseToken for Google platform',
          { userId, step: 'validate_payload' },
        );
        throw new InvalidGooglePurchaseException(
          'purchaseToken is required for Google Play purchases',
        );
      }

      const packageName =
        this.configService.get<string>('GOOGLE_PACKAGE_NAME') ||
        'com.breathaway.app';

      let purchaseDetails: GooglePurchaseDetails;
      try {
        purchaseDetails = await this.googleSubscriptionService.verifyPurchase(
          packageName,
          dto.productId,
          dto.purchaseToken,
        );
      } catch (error) {
        this.logger.warn(
          'Google Play purchase verification failed against Developer API',
          {
            userId,
            packageName,
            productId: dto.productId,
            purchaseToken: dto.purchaseToken,
            step: 'verify_google_purchase',
            err: serializeError(error),
          },
        );
        throw new InvalidGooglePurchaseException(
          'Google Play purchase verification failed: invalid or unconfirmed purchase token',
        );
      }

      if (
        isProductionEnvironment(this.configService) &&
        purchaseDetails.testPurchase
      ) {
        this.logger.warn(
          'Rejected Google Play test purchase in production environment',
          { userId, packageName, step: 'reject_test_purchase' },
        );
        throw new InvalidGooglePurchaseException(
          'Sandbox test purchases are not accepted in production',
        );
      }

      if (
        purchaseDetails.subscriptionState &&
        purchaseDetails.subscriptionState !== 'SUBSCRIPTION_STATE_ACTIVE' &&
        purchaseDetails.subscriptionState !==
          'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
      ) {
        this.logger.warn(
          'Rejected Google Play purchase with non-active subscriptionState',
          {
            userId,
            subscriptionState: purchaseDetails.subscriptionState,
            step: 'validate_subscription_state',
          },
        );
        throw new InvalidGooglePurchaseException(
          'Google Play subscription is not active',
        );
      }

      const lineItem = purchaseDetails.lineItems?.[0];
      const authoritativeProductId = lineItem?.productId;
      if (authoritativeProductId && authoritativeProductId !== dto.productId) {
        this.logger.warn(
          'Google Play productId mismatch against authoritative lineItem',
          {
            userId,
            requestedProductId: dto.productId,
            authoritativeProductId,
            step: 'validate_product_id',
          },
        );
        throw new InvalidGooglePurchaseException(
          'Product ID does not match verified Google Play purchase',
        );
      }

      const authoritativeExpiry =
        lineItem?.expiryTime ?? purchaseDetails.expiryTime;

      storeTransactionId = dto.purchaseToken;
      storeProductId = authoritativeProductId ?? dto.productId;
      purchaseDate = new Date(purchaseDetails.startTime);
      expiresDate = new Date(authoritativeExpiry ?? '');
      currencyCode = purchaseDetails.priceCurrencyCode
        ? (purchaseDetails.priceCurrencyCode as CurrencyCode)
        : undefined;
      pricePaid = purchaseDetails.priceAmountMicros
        ? Number(purchaseDetails.priceAmountMicros) / 1_000_000
        : undefined;
      countryCode = purchaseDetails.regionCode ?? purchaseDetails.countryCode;
      rawPayload = purchaseDetails as unknown as Record<string, unknown>;
    }

    // Idempotency and anti-theft check: ensure transaction is not already claimed
    const existing = await this.prisma.userSubscription.findFirst({
      where: { storePlatform: dto.storePlatform, storeTransactionId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    if (existing) {
      if (existing.userId !== userId) {
        this.logger.warn(
          'Attempted to claim subscription transaction belonging to another user',
          {
            userId,
            ownerId: existing.userId,
            storeTransactionId,
            step: 'check_ownership',
          },
        );
        throw new ConflictException(
          'This subscription purchase has already been claimed by another account',
        );
      }

      this.logger.debug(
        'Subscription already exists for storeTransactionId, returning existing',
        { storeTransactionId, step: 'check_existing' },
      );
      return existing;
    }

    if (
      isNaN(purchaseDate.getTime()) ||
      isNaN(expiresDate.getTime()) ||
      expiresDate <= purchaseDate
    ) {
      this.logger.warn(
        'Process client purchase failed: invalid subscription dates',
        { userId, expiresDate, purchaseDate, step: 'validate_dates' },
      );
      throw new InvalidSubscriptionDatesException(
        isNaN(purchaseDate.getTime()) || isNaN(expiresDate.getTime())
          ? 'Invalid or unparseable purchase or expiration date from store'
          : 'expiresDate must be after purchaseDate',
      );
    }

    return this.handleInitialPurchase({
      userId,
      storePlatform: dto.storePlatform,
      storeTransactionId,
      storeProductId,
      purchaseDate,
      expiresDate,
      currencyCode,
      pricePaid,
      countryCode,
      storeEventId,
      rawPayload,
    });
  }

  // ──────────────────────────────────────────────
  // Lifecycle handlers (called by webhook handlers)
  // ──────────────────────────────────────────────

  /**
   * Provisions a new subscription record and disburses initial credits.
   *
   * Wraps creation and credit granting in a Prisma transaction to ensure atomicity.
   * Idempotent against the store transaction ID.
   *
   * @param params - Validated purchase details from either the client or a webhook.
   * @returns The newly created subscription.
   */
  async handleInitialPurchase(params: InitialPurchaseParams) {
    const plan = await this.subscriptionPlansService.getPlanByStoreProductId(
      params.storePlatform,
      params.storeProductId,
    );

    let isNewSubscription = false;
    let subscription;
    try {
      subscription = await runInTransactionWithPostCommit(
        this.prisma,
        async (tx) => {
          // Idempotency: check inside transaction to prevent concurrent duplicate inserts
          const existing = await tx.userSubscription.findFirst({
            where: {
              storePlatform: params.storePlatform,
              storeTransactionId: params.storeTransactionId,
            },
            include: { plan: true },
          });

          if (existing) {
            if (existing.userId !== params.userId) {
              this.logger.warn(
                'Attempted to claim subscription transaction belonging to another user',
                {
                  userId: params.userId,
                  ownerId: existing.userId,
                  storeTransactionId: params.storeTransactionId,
                  step: 'check_ownership',
                },
              );
              throw new ConflictException(
                'This subscription purchase has already been claimed by another account',
              );
            }

            this.logger.debug(
              'Subscription already exists, skipping initial purchase',
              {
                storeTransactionId: params.storeTransactionId,
                step: 'check_existing',
              },
            );
            return existing;
          }

          const sub = await tx.userSubscription.create({
            data: {
              userId: params.userId,
              planId: plan.id,
              status: SubscriptionStatus.ACTIVE,
              storePlatform: params.storePlatform,
              storeTransactionId: params.storeTransactionId,
              storeProductId: params.storeProductId,
              currentPeriodStart: params.purchaseDate,
              currentPeriodEnd: params.expiresDate,
              expiresAt: params.expiresDate,
              autoRenewing: true,
              currencyCode: params.currencyCode,
              pricePaid: params.pricePaid,
              countryCode: params.countryCode,
            },
          });

          await this.logSubscriptionEvent(
            {
              subscriptionId: sub.id,
              eventType: SubscriptionEventType.INITIAL_PURCHASE,
              storePlatform: params.storePlatform,
              storeEventId: params.storeEventId,
              rawPayload: params.rawPayload,
            },
            tx,
          );

          await this.creditsService.grantCredits(
            {
              userId: params.userId,
              amount: plan.creditsGranted,
              source: CreditSource.SUBSCRIPTION,
              referenceId: sub.id,
              // SUBSCRIPTION credits are permanent — users keep them even if the
              // subscription lapses. The subscription's own expiresAt still
              // governs access to subscription-gated features.
            },
            tx,
          );

          isNewSubscription = true;
          return sub;
        },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.prisma.userSubscription.findFirst({
          where: {
            storePlatform: params.storePlatform,
            storeTransactionId: params.storeTransactionId,
          },
          include: { plan: true },
        });
        if (existing) {
          if (existing.userId !== params.userId) {
            throw new ConflictException(
              'This subscription purchase has already been claimed by another account',
            );
          }
          return existing;
        }
      }

      this.logger.error('Failed to complete initial purchase transaction', {
        userId: params.userId,
        storeTransactionId: params.storeTransactionId,
        step: 'persist_purchase',
        err: serializeError(error),
      });
      throw error;
    }

    if (isNewSubscription) {
      this.emitAuditLog({
        actionType: AuditActionType.SUBSCRIPTION_CREATED,
        userId: params.userId,
        resourceId: subscription.id,
        metadata: {
          planId: plan.id,
          storePlatform: params.storePlatform,
          storeTransactionId: params.storeTransactionId,
        },
      });
    }

    return subscription;
  }

  /**
   * Processes an auto-renewal event, extending the subscription and granting credits.
   *
   * Uses Prisma transactions for atomicity. If the event was already processed
   * (idempotency check), the method returns early without side effects.
   *
   * @param params - Renewal period details and webhook payload.
   * @returns The updated subscription, or undefined if already processed.
   */
  async handleRenewal(params: RenewalParams) {
    if (await this.isEventAlreadyProcessed(params.storeEventId)) return;

    const subscription = await this.findSubscriptionByStoreTransaction(
      params.storeTransactionId,
    );

    let updatedSubscription;
    try {
      updatedSubscription = await runInTransactionWithPostCommit(
        this.prisma,
        async (tx) => {
          const sub = await tx.userSubscription.update({
            where: { id: subscription.id },
            data: {
              currentPeriodStart: params.newPeriodStart,
              currentPeriodEnd: params.newPeriodEnd,
              expiresAt: params.newPeriodEnd,
              status: SubscriptionStatus.ACTIVE,
            },
            include: { plan: true },
          });

          await this.logSubscriptionEvent(
            {
              subscriptionId: sub.id,
              eventType: SubscriptionEventType.RENEWAL,
              storePlatform: params.storePlatform,
              storeEventId: params.storeEventId,
              rawPayload: params.rawPayload,
            },
            tx,
          );

          await this.creditsService.grantCredits(
            {
              userId: sub.userId,
              amount: sub.plan.creditsGranted,
              source: CreditSource.SUBSCRIPTION,
              referenceId: sub.id,
              // SUBSCRIPTION credits are permanent — users keep them even after
              // the renewal period ends or the subscription lapses.
            },
            tx,
          );

          enqueuePostCommit(tx, () => {
            this.emitAuditLog({
              actionType: AuditActionType.SUBSCRIPTION_BILLING_RECOVERED,
              userId: sub.userId,
              resourceId: sub.id,
              actorType: AuditActorType.SYSTEM,
              metadata: {
                newPeriodEnd: params.newPeriodEnd.toISOString(),
                storePlatform: params.storePlatform,
                creditsGranted: sub.plan.creditsGranted,
              },
            });
          });

          return sub;
        },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Duplicate renewal webhook event caught by unique constraint — skipping',
          {
            subscriptionId: subscription.id,
            storeEventId: params.storeEventId,
            step: 'persist_renewal',
          },
        );
        return undefined;
      }

      this.logger.error('Failed to process subscription renewal transaction', {
        subscriptionId: subscription.id,
        storeTransactionId: params.storeTransactionId,
        step: 'persist_renewal',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_RENEWED,
      userId: updatedSubscription.userId,
      resourceId: updatedSubscription.id,
      metadata: {
        newPeriodEnd: params.newPeriodEnd.toISOString(),
        storePlatform: params.storePlatform,
      },
    });

    return updatedSubscription;
  }

  /**
   * Marks a subscription as cancelled but retains its active status until expiration.
   *
   * Sets autoRenewing to false. The user retains access and credits until the
   * current billing period ends.
   *
   * @param params - Cancellation details from the store webhook.
   * @returns The updated subscription, or undefined if already processed.
   */
  async handleCancellation(params: CancellationParams) {
    if (await this.isEventAlreadyProcessed(params.storeEventId)) return;

    const subscription = await this.findSubscriptionByStoreTransaction(
      params.storeTransactionId,
    );

    const now = DateUtil.now();

    let updatedSubscription;
    try {
      updatedSubscription = await this.prisma.$transaction(async (tx) => {
        const sub = await tx.userSubscription.update({
          where: { id: subscription.id },
          data: {
            autoRenewing: false,
            cancelledAt: now,
          },
        });

        await this.logSubscriptionEvent(
          {
            subscriptionId: subscription.id,
            eventType: SubscriptionEventType.CANCELLATION,
            storePlatform: params.storePlatform,
            storeEventId: params.storeEventId,
            rawPayload: params.rawPayload,
          },
          tx,
        );

        return sub;
      });
    } catch (error) {
      this.logger.error(
        'Failed to process subscription cancellation transaction',
        {
          subscriptionId: subscription.id,
          storeTransactionId: params.storeTransactionId,
          step: 'persist_cancellation',
          err: serializeError(error),
        },
      );
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_CANCELLED,
      userId: subscription.userId,
      resourceId: subscription.id,
      metadata: {
        cancelledAt: now.toISOString(),
        storePlatform: params.storePlatform,
      },
    });

    return updatedSubscription;
  }

  /**
   * Transitions a subscription into a grace period due to a billing issue.
   *
   * The user retains access while the store attempts to recover payment.
   *
   * @param params - Details of the grace period event.
   * @returns The updated subscription, or undefined if already processed.
   */
  async handleGracePeriod(params: GracePeriodParams) {
    if (await this.isEventAlreadyProcessed(params.storeEventId)) return;

    const subscription = await this.findSubscriptionByStoreTransaction(
      params.storeTransactionId,
    );

    let updatedSubscription;
    try {
      updatedSubscription = await this.prisma.$transaction(async (tx) => {
        const sub = await tx.userSubscription.update({
          where: { id: subscription.id },
          data: { status: SubscriptionStatus.GRACE_PERIOD },
        });

        await this.logSubscriptionEvent(
          {
            subscriptionId: subscription.id,
            eventType: SubscriptionEventType.GRACE_PERIOD_ENTERED,
            storePlatform: params.storePlatform,
            storeEventId: params.storeEventId,
            rawPayload: params.rawPayload,
          },
          tx,
        );

        return sub;
      });
    } catch (error) {
      this.logger.error(
        'Failed to process subscription grace period transaction',
        {
          subscriptionId: subscription.id,
          storeTransactionId: params.storeTransactionId,
          step: 'persist_grace_period',
          err: serializeError(error),
        },
      );
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_GRACE_PERIOD_ENTERED,
      userId: updatedSubscription.userId,
      resourceId: updatedSubscription.id,
      actorType: AuditActorType.SYSTEM,
      metadata: {
        storePlatform: params.storePlatform,
      },
    });

    return updatedSubscription;
  }

  /**
   * Recovers a subscription from a grace period or paused state after successful payment.
   *
   * Extends the expiration date and disburses the credits owed for the new period.
   *
   * @param params - Details of the recovered billing period.
   * @returns The updated subscription, or undefined if already processed.
   */
  async handleBillingRecovery(params: BillingRecoveryParams) {
    if (await this.isEventAlreadyProcessed(params.storeEventId)) return;

    const subscription = await this.findSubscriptionByStoreTransaction(
      params.storeTransactionId,
    );

    let updatedSubscription;
    try {
      updatedSubscription = await runInTransactionWithPostCommit(
        this.prisma,
        async (tx) => {
          const sub = await tx.userSubscription.update({
            where: { id: subscription.id },
            data: {
              status: SubscriptionStatus.ACTIVE,
              currentPeriodEnd: params.newPeriodEnd,
              expiresAt: params.newPeriodEnd,
            },
            include: { plan: true },
          });

          await this.logSubscriptionEvent(
            {
              subscriptionId: sub.id,
              eventType: SubscriptionEventType.BILLING_RECOVERY,
              storePlatform: params.storePlatform,
              storeEventId: params.storeEventId,
              rawPayload: params.rawPayload,
            },
            tx,
          );

          await this.creditsService.grantCredits(
            {
              userId: sub.userId,
              amount: sub.plan.creditsGranted,
              source: CreditSource.SUBSCRIPTION,
              referenceId: sub.id,
              // SUBSCRIPTION credits are permanent — users keep them even after
              // the renewal period ends or the subscription lapses.
            },
            tx,
          );

          enqueuePostCommit(tx, () => {
            this.emitAuditLog({
              actionType: AuditActionType.SUBSCRIPTION_BILLING_RECOVERED,
              userId: sub.userId,
              resourceId: sub.id,
              actorType: AuditActorType.SYSTEM,
              metadata: {
                newPeriodEnd: params.newPeriodEnd.toISOString(),
                storePlatform: params.storePlatform,
                creditsGranted: sub.plan.creditsGranted,
              },
            });
          });

          return sub;
        },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.debug(
          'Duplicate billing recovery webhook event caught by unique constraint — skipping',
          {
            subscriptionId: subscription.id,
            storeEventId: params.storeEventId,
            step: 'persist_billing_recovery',
          },
        );
        return undefined;
      }

      this.logger.error(
        'Failed to process subscription billing recovery transaction',
        {
          subscriptionId: subscription.id,
          storeTransactionId: params.storeTransactionId,
          step: 'persist_billing_recovery',
          err: serializeError(error),
        },
      );
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_GRACE_PERIOD_ENTERED,
      userId: updatedSubscription.userId,
      resourceId: updatedSubscription.id,
      actorType: AuditActorType.SYSTEM,
      metadata: {
        storePlatform: params.storePlatform,
      },
    });

    return updatedSubscription;
  }

  /**
   * Immediately revokes a subscription, typically due to a refund or chargeback.
   *
   * Access is terminated instantly. (Note: Retracting already spent credits is handled
   * separately if required by business logic).
   *
   * @param params - Revocation details from the store.
   * @returns The updated subscription, or undefined if already processed.
   */
  async handleRevocation(params: RevocationParams) {
    if (await this.isEventAlreadyProcessed(params.storeEventId)) return;

    const subscription = await this.findSubscriptionByStoreTransaction(
      params.storeTransactionId,
    );

    let updatedSubscription;
    try {
      updatedSubscription = await this.prisma.$transaction(async (tx) => {
        const sub = await tx.userSubscription.update({
          where: { id: subscription.id },
          data: { status: SubscriptionStatus.REVOKED },
        });

        await this.logSubscriptionEvent(
          {
            subscriptionId: subscription.id,
            eventType: SubscriptionEventType.REVOCATION,
            storePlatform: params.storePlatform,
            storeEventId: params.storeEventId,
            rawPayload: params.rawPayload,
          },
          tx,
        );

        return sub;
      });
    } catch (error) {
      this.logger.error(
        'Failed to process subscription revocation transaction',
        {
          subscriptionId: subscription.id,
          storeTransactionId: params.storeTransactionId,
          step: 'persist_revocation',
          err: serializeError(error),
        },
      );
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_REVOKED,
      userId: subscription.userId,
      resourceId: subscription.id,
      metadata: { storePlatform: params.storePlatform },
    });

    return updatedSubscription;
  }

  /**
   * Marks a subscription as expired when the billing period ends without renewal.
   *
   * Prevents duplicate expirations if the subscription is already in a terminal state.
   *
   * @param storeTransactionId - The original transaction ID identifying the subscription.
   * @param storePlatform - The platform the subscription belongs to.
   * @returns The updated subscription, or the existing one if already terminal.
   */
  async handleExpiry(storeTransactionId: string, storePlatform: StorePlatform) {
    const subscription =
      await this.findSubscriptionByStoreTransaction(storeTransactionId);

    // Don't re-expire an already expired/revoked subscription
    if (
      subscription.status === SubscriptionStatus.EXPIRED ||
      subscription.status === SubscriptionStatus.REVOKED
    ) {
      this.logger.debug(
        `Subscription "${subscription.id}" already in terminal state "${subscription.status}" — skipping expiry`,
        {
          subscriptionId: subscription.id,
          status: subscription.status,
          step: 'persist_expiry',
        },
      );
      return subscription;
    }

    let updatedSubscription;
    try {
      updatedSubscription = await this.prisma.$transaction(async (tx) => {
        const sub = await tx.userSubscription.update({
          where: { id: subscription.id },
          data: { status: SubscriptionStatus.EXPIRED },
        });

        await this.logSubscriptionEvent(
          {
            subscriptionId: subscription.id,
            eventType: SubscriptionEventType.EXPIRY,
            storePlatform,
          },
          tx,
        );

        return sub;
      });
    } catch (error) {
      this.logger.error('Failed to process subscription expiry transaction', {
        subscriptionId: subscription.id,
        storeTransactionId,
        step: 'persist_expiry',
        err: serializeError(error),
      });
      throw error;
    }

    this.emitAuditLog({
      actionType: AuditActionType.SUBSCRIPTION_EXPIRED,
      userId: subscription.userId,
      resourceId: subscription.id,
      metadata: { storePlatform },
    });

    return updatedSubscription;
  }

  // ──────────────────────────────────────────────
  // Maintenance (C3 fix — atomic batch)
  // ──────────────────────────────────────────────

  /**
   * Batch processes expirations for all subscriptions past their end date.
   *
   * Designed to be run by a cron job or background worker to sweep stale subscriptions
   * that haven't received a timely renewal webhook. Wraps all updates in a single transaction.
   *
   * @returns The number of subscriptions expired during this sweep.
   */
  async expireSubscriptions(): Promise<number> {
    const now = DateUtil.now();

    try {
      return await this.prisma.$transaction(async (tx) => {
        const expiredSubscriptions = await tx.userSubscription.findMany({
          where: {
            status: {
              in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.GRACE_PERIOD],
            },
            expiresAt: { lte: now },
          },
        });

        if (expiredSubscriptions.length === 0) {
          return 0;
        }

        const ids = expiredSubscriptions.map((s) => s.id);

        // Batch status update
        await tx.userSubscription.updateMany({
          where: { id: { in: ids } },
          data: { status: SubscriptionStatus.EXPIRED },
        });

        // Batch event creation
        await tx.subscriptionEvent.createMany({
          data: expiredSubscriptions.map((s) => ({
            subscriptionId: s.id,
            eventType: SubscriptionEventType.EXPIRY,
            storePlatform: s.storePlatform,
          })),
        });

        this.logger.event(LOG_EVENT.SUBSCRIPTION_EXPIRED_BATCH, {
          expiredCount: expiredSubscriptions.length,
        });

        return expiredSubscriptions.length;
      });
    } catch (error) {
      this.logger.error('Failed to expire subscriptions in batch', {
        step: 'persist_expire_batch',
        err: serializeError(error),
      });
      throw error;
    }
  }

  // ──────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────

  /**
   * Locates a subscription by its store-provided transaction identifier.
   *
   * @param storeTransactionId - The transaction ID to search for.
   * @returns The matching subscription entity.
   * @throws {SubscriptionNotFoundException} When no matching subscription exists.
   */
  async findSubscriptionByStoreTransaction(storeTransactionId: string) {
    const subscription = await this.prisma.userSubscription.findFirst({
      where: { storeTransactionId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!subscription) {
      this.logger.warn('Subscription not found by store transaction ID', {
        storeTransactionId,
        step: 'fetch',
      });
      throw new SubscriptionNotFoundException(
        `Subscription with store transaction ID "${storeTransactionId}" not found`,
      );
    }

    return subscription;
  }

  // ──────────────────────────────────────────────
  // Private helpers
  // ──────────────────────────────────────────────

  /**
   * C2 fix — Idempotency guard.
   * Returns true if a SubscriptionEvent with this storeEventId already exists,
   * meaning the webhook has already been processed.
   */
  private async isEventAlreadyProcessed(
    storeEventId?: string,
  ): Promise<boolean> {
    if (!storeEventId) return false;

    const existing = await this.prisma.subscriptionEvent.findFirst({
      where: { storeEventId },
      select: { id: true },
    });

    if (existing) {
      this.logger.debug(
        'Duplicate webhook event, already processed, skipping',
        { storeEventId, step: 'check_processed' },
      );
      return true;
    }

    return false;
  }

  /**
   * Appends an immutable `SubscriptionEvent` audit entry inside an optional transaction,
   * recording `storeEventId` for webhook idempotency deduplication.
   *
   * @param params - Subscription ID, lifecycle event type, store platform, and payload metadata.
   * @param tx - Optional Prisma transaction client when invoked atomically with state updates.
   */
  private async logSubscriptionEvent(
    params: LogEventParams,
    tx?: Prisma.TransactionClient,
  ) {
    const client = tx ?? this.prisma;

    await client.subscriptionEvent.create({
      data: {
        subscriptionId: params.subscriptionId,
        eventType: params.eventType,
        storePlatform: params.storePlatform,
        storeEventId: params.storeEventId,
        rawPayload: params.rawPayload
          ? (params.rawPayload as Prisma.InputJsonValue)
          : undefined,
      },
    });
  }
}
