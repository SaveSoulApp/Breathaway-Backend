import {
  CreditSource,
  CreditTransactionType,
  DisputeStatus,
  DisputeType,
  PaymentEventActorType,
  PaymentGateway,
  PaymentOrderEventType,
  PaymentOrderStatus,
  PaymentRefundType,
  PaymentResolutionSource,
  StorePlatform,
  SubscriptionEventType,
  SubscriptionStatus,
  TransactionChannel,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';

import {
  TimelineActorType,
  TimelineCategory,
  TimelineEventType,
  TimelineSource,
} from '../enums';
import { TimelineNode } from '../interfaces';
import {
  createTimelineNode,
  formatMinorCurrency,
} from './timeline-node.helpers';

export interface TimelinePaymentOrderEventRecord {
  id: string;
  eventType: PaymentOrderEventType;
  actorType: PaymentEventActorType;
  actorId: string | null;
  previousStatus: PaymentOrderStatus | null;
  newStatus: PaymentOrderStatus | null;
  gatewayEventId: string | null;
  amount: number | null;
  creditsDelta: number | null;
  metadata: unknown;
  occurredAt: Date;
  createdAt: Date;
  refundId: string | null;
  disputeId: string | null;
}

export interface TimelinePaymentRefundRecord {
  id: string;
  gatewayRefundId: string;
  refundType: PaymentRefundType;
  amount: number;
  currency: string;
  creditsRevoked: number;
  reason: string | null;
  acquirerRef: string | null;
  occurredAt: Date;
}

export interface TimelinePaymentDisputeRecord {
  id: string;
  gatewayDisputeId: string;
  disputeType: DisputeType;
  status: DisputeStatus;
  amount: number;
  feeAmount: number | null;
  currency: string;
  reason: string | null;
  creditsRequested: number;
  creditsRevoked: number;
  likesVoidedCount: number;
  accountHeld: boolean;
  openedAt: Date;
  respondBy: Date | null;
  closedAt: Date | null;
  resolutionSource: PaymentResolutionSource | null;
  resolvedBy: string | null;
}

export interface TimelinePaymentOrderRecord {
  id: string;
  planId: string;
  plan: { id: string; name: string; creditsGranted: number };
  amount: number;
  originalAmount: number | null;
  discountAmount: number | null;
  currency: string;
  countryCode: string;
  gateway: PaymentGateway;
  status: PaymentOrderStatus;
  gatewayOrderId: string;
  transactionId: string | null;
  transaction?: { id?: string; gatewayTransactionId: string } | null;
  createdAt: Date;
  updatedAt: Date;
  events: TimelinePaymentOrderEventRecord[];
  refunds: TimelinePaymentRefundRecord[];
  disputes: TimelinePaymentDisputeRecord[];
}

export interface TimelineSubscriptionEventRecord {
  id: string;
  eventType: SubscriptionEventType;
  storePlatform: StorePlatform;
  storeEventId: string | null;
  createdAt: Date;
}

export interface TimelineSubscriptionRecord {
  id: string;
  planId: string;
  plan: { id: string; name: string; creditsGranted: number };
  status: SubscriptionStatus;
  storePlatform: StorePlatform;
  storeTransactionId: string | null;
  pricePaid: number | null;
  currencyCode: string | null;
  countryCode: string | null;
  autoRenewing: boolean;
  cancelledAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  events: TimelineSubscriptionEventRecord[];
}

export interface TimelineStandaloneTransactionRecord {
  id: string;
  gateway: PaymentGateway;
  gatewayTransactionId: string;
  type: TransactionType;
  status: TransactionStatus;
  channel: TransactionChannel | null;
  productId: string;
  creditsGranted: number | null;
  amount: number | null;
  currency: string | null;
  occurredAt: Date;
  paymentOrder: { id: string } | null;
}

export interface TimelineCreditLedgerRecord {
  id: string;
  transactionType: CreditTransactionType;
  amount: number;
  source: CreditSource;
  referenceId: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}

const ORDER_EVENT_MAP: Record<PaymentOrderEventType, TimelineEventType> = {
  [PaymentOrderEventType.ORDER_CREATED]: TimelineEventType.ORDER_CREATED,
  [PaymentOrderEventType.PAYMENT_CAPTURED]: TimelineEventType.PAYMENT_CAPTURED,
  [PaymentOrderEventType.PAYMENT_FAILED]: TimelineEventType.PAYMENT_FAILED,
  [PaymentOrderEventType.PAYMENT_EXPIRED]: TimelineEventType.PAYMENT_EXPIRED,
  [PaymentOrderEventType.REFUND_PROCESSED]: TimelineEventType.REFUND_PROCESSED,
  [PaymentOrderEventType.INQUIRY_OPENED]: TimelineEventType.INQUIRY_OPENED,
  [PaymentOrderEventType.INQUIRY_CLOSED]: TimelineEventType.INQUIRY_CLOSED,
  [PaymentOrderEventType.DISPUTE_OPENED]: TimelineEventType.DISPUTE_OPENED,
  [PaymentOrderEventType.DISPUTE_UPDATED]: TimelineEventType.DISPUTE_UPDATED,
  [PaymentOrderEventType.CREDITS_REVOKED]: TimelineEventType.CREDITS_REVOKED,
  [PaymentOrderEventType.LIKES_VOIDED]: TimelineEventType.LIKES_VOIDED,
  [PaymentOrderEventType.LIKES_RESTORED]: TimelineEventType.LIKES_RESTORED,
  [PaymentOrderEventType.ACCOUNT_SUSPENDED]:
    TimelineEventType.ACCOUNT_SUSPENDED,
  [PaymentOrderEventType.DISPUTE_WON]: TimelineEventType.DISPUTE_WON,
  [PaymentOrderEventType.DISPUTE_LOST]: TimelineEventType.DISPUTE_LOST,
  [PaymentOrderEventType.CREDITS_RESTORED]: TimelineEventType.CREDITS_RESTORED,
  [PaymentOrderEventType.CREDITS_ADJUSTED]: TimelineEventType.CREDITS_ADJUSTED,
  [PaymentOrderEventType.ACCOUNT_RESTORED]: TimelineEventType.ACCOUNT_RESTORED,
  [PaymentOrderEventType.ADMIN_HOLD_LIFTED]:
    TimelineEventType.ADMIN_HOLD_LIFTED,
  [PaymentOrderEventType.ADMIN_DISPUTE_RESOLVED]:
    TimelineEventType.ADMIN_DISPUTE_RESOLVED,
};

const SUBSCRIPTION_EVENT_MAP: Record<SubscriptionEventType, TimelineEventType> =
  {
    [SubscriptionEventType.INITIAL_PURCHASE]:
      TimelineEventType.SUBSCRIPTION_CREATED,
    [SubscriptionEventType.RENEWAL]: TimelineEventType.SUBSCRIPTION_RENEWED,
    [SubscriptionEventType.CANCELLATION]:
      TimelineEventType.SUBSCRIPTION_CANCELLED,
    [SubscriptionEventType.GRACE_PERIOD_ENTERED]:
      TimelineEventType.SUBSCRIPTION_GRACE_PERIOD_ENTERED,
    [SubscriptionEventType.BILLING_RECOVERY]:
      TimelineEventType.SUBSCRIPTION_BILLING_RECOVERED,
    [SubscriptionEventType.REVOCATION]: TimelineEventType.SUBSCRIPTION_REVOKED,
    [SubscriptionEventType.REFUND]: TimelineEventType.SUBSCRIPTION_REFUNDED,
    [SubscriptionEventType.PRICE_CHANGE_CONFIRMED]:
      TimelineEventType.SUBSCRIPTION_PRICE_CHANGED,
    [SubscriptionEventType.EXPIRY]: TimelineEventType.SUBSCRIPTION_EXPIRED,
  };

function mapPaymentActorType(
  actorType: PaymentEventActorType,
  eventType: PaymentOrderEventType,
): TimelineActorType {
  if (actorType === PaymentEventActorType.ADMIN) {
    return TimelineActorType.ADMIN;
  }
  if (eventType === PaymentOrderEventType.ORDER_CREATED) {
    return TimelineActorType.USER;
  }
  return TimelineActorType.SYSTEM;
}

/**
 * Maps payment orders (with nested #159 lifecycle/dispute/refund events), subscriptions,
 * standalone IAP transactions, and non-like credit ledger entries into timeline nodes.
 */
export function mapMonetizationEvents(params: {
  paymentOrders: TimelinePaymentOrderRecord[];
  subscriptions: TimelineSubscriptionRecord[];
  transactions: TimelineStandaloneTransactionRecord[];
  creditLedger: TimelineCreditLedgerRecord[];
  knownLikeIds: Set<string>;
}): TimelineNode[] {
  const {
    paymentOrders,
    subscriptions,
    transactions,
    creditLedger,
    knownLikeIds,
  } = params;
  const nodes: TimelineNode[] = [];
  const gatewayTxIdByOrderId = new Map<string, string>();
  for (const tx of transactions) {
    if (tx.paymentOrder?.id && tx.gatewayTransactionId) {
      gatewayTxIdByOrderId.set(tx.paymentOrder.id, tx.gatewayTransactionId);
    }
  }

  for (const order of paymentOrders) {
    const refundById = new Map(order.refunds.map((r) => [r.id, r]));
    const disputeById = new Map(order.disputes.map((d) => [d.id, d]));
    const gatewayTransactionId =
      order.transaction?.gatewayTransactionId ??
      gatewayTxIdByOrderId.get(order.id) ??
      null;

    const children = order.events.map((ev) => {
      const linkedRefund = ev.refundId
        ? refundById.get(ev.refundId)
        : undefined;
      const linkedDispute = ev.disputeId
        ? disputeById.get(ev.disputeId)
        : undefined;

      return createTimelineNode({
        id: `pg:order-event:${ev.id}`,
        occurredAt: ev.occurredAt ?? ev.createdAt,
        category: TimelineCategory.MONETIZATION,
        eventType:
          ORDER_EVENT_MAP[ev.eventType] ?? TimelineEventType.PAYMENT_ORDER,
        actorType: mapPaymentActorType(ev.actorType, ev.eventType),
        source: TimelineSource.POSTGRES,
        title: ev.eventType.replaceAll('_', ' '),
        summary: buildOrderEventSummary(ev, order.currency),
        resourceType: 'PaymentOrderEvent',
        resourceId: ev.id,
        correlationId: order.id,
        metadata: {
          orderId: order.id,
          gateway: order.gateway,
          previousStatus: ev.previousStatus,
          newStatus: ev.newStatus,
          amount: ev.amount,
          currency: order.currency,
          creditsDelta: ev.creditsDelta,
          actorId: ev.actorId,
          gatewayEventId: ev.gatewayEventId,
          ...(ev.eventType === PaymentOrderEventType.PAYMENT_CAPTURED &&
            gatewayTransactionId && {
              gatewayTransactionId,
            }),
          ...(linkedRefund && {
            refundId: linkedRefund.id,
            refundType: linkedRefund.refundType,
            gatewayRefundId: linkedRefund.gatewayRefundId,
            refundReason: linkedRefund.reason,
            acquirerRef: linkedRefund.acquirerRef,
          }),
          ...(linkedDispute && {
            disputeId: linkedDispute.id,
            disputeType: linkedDispute.disputeType,
            disputeStatus: linkedDispute.status,
            gatewayDisputeId: linkedDispute.gatewayDisputeId,
            disputeReason: linkedDispute.reason,
            feeAmount: linkedDispute.feeAmount,
            respondBy: linkedDispute.respondBy?.toISOString() ?? null,
            resolutionSource: linkedDispute.resolutionSource,
            resolvedBy: linkedDispute.resolvedBy,
          }),
        },
      });
    });

    const formattedAmount = formatMinorCurrency(order.amount, order.currency);
    nodes.push(
      createTimelineNode({
        id: `pg:order:${order.id}`,
        occurredAt: order.createdAt,
        category: TimelineCategory.MONETIZATION,
        eventType: TimelineEventType.PAYMENT_ORDER,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Payment order: ${order.plan.name} (${formattedAmount})`,
        summary: `${order.gateway} order ${order.gatewayOrderId}${gatewayTransactionId ? ` (txn ${gatewayTransactionId})` : ''} — status: ${order.status} (${order.plan.creditsGranted} credits)`,
        resourceType: 'PaymentOrder',
        resourceId: order.id,
        correlationId: order.id,
        metadata: {
          planId: order.planId,
          planName: order.plan.name,
          creditsGranted: order.plan.creditsGranted,
          amount: order.amount,
          originalAmount: order.originalAmount,
          discountAmount: order.discountAmount,
          currency: order.currency,
          countryCode: order.countryCode,
          gateway: order.gateway,
          gatewayOrderId: order.gatewayOrderId,
          status: order.status,
          transactionId: order.transactionId,
          gatewayTransactionId,
        },
        children,
      }),
    );
  }

  for (const sub of subscriptions) {
    const children = sub.events.map((ev) =>
      createTimelineNode({
        id: `pg:sub-event:${ev.id}`,
        occurredAt: ev.createdAt,
        category: TimelineCategory.MONETIZATION,
        eventType:
          SUBSCRIPTION_EVENT_MAP[ev.eventType] ??
          TimelineEventType.SUBSCRIPTION,
        actorType:
          ev.eventType === SubscriptionEventType.CANCELLATION
            ? TimelineActorType.USER
            : TimelineActorType.SYSTEM,
        source: TimelineSource.POSTGRES,
        title: `Subscription ${ev.eventType.replaceAll('_', ' ').toLowerCase()}`,
        summary: `${sub.plan.name} on ${ev.storePlatform}`,
        resourceType: 'SubscriptionEvent',
        resourceId: ev.id,
        correlationId: sub.id,
        metadata: {
          storePlatform: ev.storePlatform,
          storeEventId: ev.storeEventId,
        },
      }),
    );

    nodes.push(
      createTimelineNode({
        id: `pg:subscription:${sub.id}`,
        occurredAt: sub.createdAt,
        category: TimelineCategory.MONETIZATION,
        eventType: TimelineEventType.SUBSCRIPTION,
        actorType: TimelineActorType.USER,
        source: TimelineSource.POSTGRES,
        title: `Subscription: ${sub.plan.name}`,
        summary: `${sub.storePlatform} subscription (${sub.status})${sub.pricePaid !== null && sub.currencyCode ? ` — ${sub.currencyCode} ${sub.pricePaid}` : ''}`,
        resourceType: 'UserSubscription',
        resourceId: sub.id,
        correlationId: sub.id,
        metadata: {
          planId: sub.planId,
          planName: sub.plan.name,
          status: sub.status,
          storePlatform: sub.storePlatform,
          storeTransactionId: sub.storeTransactionId,
          pricePaid: sub.pricePaid,
          currencyCode: sub.currencyCode,
          autoRenewing: sub.autoRenewing,
          expiresAt: sub.expiresAt.toISOString(),
        },
        children,
      }),
    );
  }

  // Standalone IAP / webhook transactions not backed by a web PaymentOrder
  for (const tx of transactions) {
    if (tx.paymentOrder) {
      continue;
    }

    nodes.push(
      createTimelineNode({
        id: `pg:tx:${tx.id}`,
        occurredAt: tx.occurredAt,
        category: TimelineCategory.MONETIZATION,
        eventType: TimelineEventType.STANDALONE_TRANSACTION,
        actorType:
          tx.type === TransactionType.PURCHASE
            ? TimelineActorType.USER
            : TimelineActorType.SYSTEM,
        source: TimelineSource.POSTGRES,
        title: `${tx.type} transaction (${tx.productId})`,
        summary: `${tx.gateway} ${tx.type} — ${tx.status}${tx.creditsGranted ? ` (+${tx.creditsGranted} credits)` : ''}`,
        resourceType: 'Transaction',
        resourceId: tx.id,
        correlationId: tx.id,
        metadata: {
          gateway: tx.gateway,
          gatewayTransactionId: tx.gatewayTransactionId,
          type: tx.type,
          status: tx.status,
          channel: tx.channel,
          productId: tx.productId,
          creditsGranted: tx.creditsGranted,
          amount: tx.amount,
          currency: tx.currency,
        },
      }),
    );
  }

  // Map non-like credit ledger entries (and any orphan LIKE_USAGE not matched to a Like row)
  for (const entry of creditLedger) {
    if (
      entry.source === CreditSource.LIKE_USAGE &&
      entry.referenceId &&
      knownLikeIds.has(entry.referenceId)
    ) {
      continue;
    }

    // Purchase/Refund/Chargeback/DisputeReversal credits tied to PaymentOrders are shown
    // in context on PaymentOrderEvent, while standalone ADMIN, BONUS, REFERRAL, EXPIRED
    // and IAP grants remain top-level credit events.
    if (
      entry.source === CreditSource.PURCHASE &&
      paymentOrders.some((o) => o.transactionId === entry.referenceId)
    ) {
      continue;
    }

    const isCredit = entry.transactionType === CreditTransactionType.CREDIT;
    const eventType =
      entry.source === CreditSource.EXPIRED
        ? TimelineEventType.CREDITS_EXPIRED
        : isCredit
          ? TimelineEventType.CREDITS_GRANTED
          : TimelineEventType.CREDITS_DEDUCTED;

    const actorType =
      entry.source === CreditSource.ADMIN
        ? TimelineActorType.ADMIN
        : TimelineActorType.SYSTEM;

    nodes.push(
      createTimelineNode({
        id: `pg:credit:${entry.id}`,
        occurredAt: entry.createdAt,
        category: TimelineCategory.MONETIZATION,
        eventType,
        actorType,
        source: TimelineSource.POSTGRES,
        title: `${isCredit ? '+' : '-'}${entry.amount} credits (${entry.source})`,
        summary: `${entry.transactionType} of ${entry.amount} credit(s) from ${entry.source}`,
        resourceType: 'CreditLedger',
        resourceId: entry.id,
        correlationId: entry.referenceId,
        metadata: {
          transactionType: entry.transactionType,
          amount: entry.amount,
          source: entry.source,
          referenceId: entry.referenceId,
          expiresAt: entry.expiresAt?.toISOString() ?? null,
        },
      }),
    );
  }

  return nodes;
}

function buildOrderEventSummary(
  ev: TimelinePaymentOrderEventRecord,
  currency: string,
): string {
  const parts: string[] = [];
  if (ev.previousStatus && ev.newStatus) {
    parts.push(`${ev.previousStatus} → ${ev.newStatus}`);
  } else if (ev.newStatus) {
    parts.push(`Status: ${ev.newStatus}`);
  }
  if (ev.amount !== null) {
    parts.push(`Amount: ${formatMinorCurrency(ev.amount, currency)}`);
  }
  if (ev.creditsDelta !== null && ev.creditsDelta !== 0) {
    parts.push(`Credits: ${ev.creditsDelta > 0 ? '+' : ''}${ev.creditsDelta}`);
  }
  return parts.length > 0 ? parts.join(' | ') : ev.eventType;
}
