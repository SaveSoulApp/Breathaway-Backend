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

import { TimelineActorType, TimelineEventType } from '../enums';
import { mapMonetizationEvents } from '../mappers';

describe('mapMonetizationEvents', () => {
  it('nests #159 PaymentOrderEvent, refund, and dispute metadata under PaymentOrder', () => {
    const nodes = mapMonetizationEvents({
      paymentOrders: [
        {
          id: 'order-1',
          planId: 'plan-1',
          plan: { id: 'plan-1', name: '10 Likes Pack', creditsGranted: 10 },
          amount: 29900,
          originalAmount: 39900,
          discountAmount: 10000,
          currency: 'INR',
          countryCode: 'IN',
          gateway: PaymentGateway.RAZORPAY,
          status: PaymentOrderStatus.DISPUTED,
          gatewayOrderId: 'order_rzp_1',
          transactionId: 'tx-1',
          createdAt: new Date('2026-01-02T10:00:00.000Z'),
          updatedAt: new Date('2026-01-05T12:00:00.000Z'),
          refunds: [
            {
              id: 'ref-1',
              gatewayRefundId: 'rfnd_1',
              refundType: PaymentRefundType.MERCHANT_INITIATED,
              amount: 10000,
              currency: 'INR',
              creditsRevoked: 3,
              reason: 'Partial goodwill',
              acquirerRef: 'ARN123',
              occurredAt: new Date('2026-01-04T09:00:00.000Z'),
            },
          ],
          disputes: [
            {
              id: 'disp-1',
              gatewayDisputeId: 'disp_rzp_1',
              disputeType: DisputeType.CHARGEBACK,
              status: DisputeStatus.OPEN,
              amount: 19900,
              feeAmount: 500,
              currency: 'INR',
              reason: 'fraudulent',
              creditsRequested: 7,
              creditsRevoked: 7,
              likesVoidedCount: 2,
              accountHeld: true,
              openedAt: new Date('2026-01-05T12:00:00.000Z'),
              respondBy: new Date('2026-01-12T12:00:00.000Z'),
              closedAt: null,
              resolutionSource: PaymentResolutionSource.WEBHOOK,
              resolvedBy: null,
            },
          ],
          events: [
            {
              id: 'ev-1',
              eventType: PaymentOrderEventType.ORDER_CREATED,
              actorType: PaymentEventActorType.SYSTEM,
              actorId: null,
              previousStatus: null,
              newStatus: PaymentOrderStatus.PENDING,
              gatewayEventId: 'order_rzp_1',
              amount: 29900,
              creditsDelta: null,
              metadata: null,
              occurredAt: new Date('2026-01-02T10:00:00.000Z'),
              createdAt: new Date('2026-01-02T10:00:00.000Z'),
              refundId: null,
              disputeId: null,
            },
            {
              id: 'ev-2',
              eventType: PaymentOrderEventType.REFUND_PROCESSED,
              actorType: PaymentEventActorType.WEBHOOK,
              actorId: null,
              previousStatus: PaymentOrderStatus.PAID,
              newStatus: PaymentOrderStatus.PARTIALLY_REFUNDED,
              gatewayEventId: 'rfnd_1',
              amount: 10000,
              creditsDelta: -3,
              metadata: null,
              occurredAt: new Date('2026-01-04T09:00:00.000Z'),
              createdAt: new Date('2026-01-04T09:00:00.000Z'),
              refundId: 'ref-1',
              disputeId: null,
            },
            {
              id: 'ev-3',
              eventType: PaymentOrderEventType.ADMIN_HOLD_LIFTED,
              actorType: PaymentEventActorType.ADMIN,
              actorId: 'admin-hash-1',
              previousStatus: null,
              newStatus: null,
              gatewayEventId: null,
              amount: null,
              creditsDelta: null,
              metadata: null,
              occurredAt: new Date('2026-01-06T08:00:00.000Z'),
              createdAt: new Date('2026-01-06T08:00:00.000Z'),
              refundId: null,
              disputeId: 'disp-1',
            },
          ],
        },
      ],
      subscriptions: [
        {
          id: 'sub-1',
          planId: 'plan-sub',
          plan: { id: 'plan-sub', name: 'Monthly Pro', creditsGranted: 30 },
          status: SubscriptionStatus.ACTIVE,
          storePlatform: StorePlatform.APPLE,
          storeTransactionId: 'apple-tx-1',
          pricePaid: 9.99,
          currencyCode: 'USD',
          countryCode: 'US',
          autoRenewing: true,
          cancelledAt: null,
          expiresAt: new Date('2026-02-01T00:00:00.000Z'),
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          events: [
            {
              id: 'sub-ev-1',
              eventType: SubscriptionEventType.GRACE_PERIOD_ENTERED,
              storePlatform: StorePlatform.APPLE,
              storeEventId: 'se-1',
              createdAt: new Date('2026-01-15T00:00:00.000Z'),
            },
          ],
        },
      ],
      transactions: [
        {
          id: 'tx-1',
          gateway: PaymentGateway.RAZORPAY,
          gatewayTransactionId: 'pay_1',
          type: TransactionType.PURCHASE,
          status: TransactionStatus.COMPLETED,
          channel: TransactionChannel.WEB,
          productId: 'plan-1',
          creditsGranted: 10,
          amount: 299,
          currency: 'INR',
          occurredAt: new Date('2026-01-02T10:01:00.000Z'),
          paymentOrder: { id: 'order-1' },
        },
        {
          id: 'tx-iap',
          gateway: PaymentGateway.REVENUECAT,
          gatewayTransactionId: 'rc_1',
          type: TransactionType.PURCHASE,
          status: TransactionStatus.COMPLETED,
          channel: TransactionChannel.IOS,
          productId: 'likes_10',
          creditsGranted: 10,
          amount: 4.99,
          currency: 'USD',
          occurredAt: new Date('2026-01-03T10:00:00.000Z'),
          paymentOrder: null,
        },
      ],
      creditLedger: [
        {
          id: 'cl-purchase-linked',
          transactionType: CreditTransactionType.CREDIT,
          amount: 10,
          source: CreditSource.PURCHASE,
          referenceId: 'tx-1',
          expiresAt: null,
          createdAt: new Date('2026-01-02T10:01:00.000Z'),
        },
        {
          id: 'cl-like-usage',
          transactionType: CreditTransactionType.DEBIT,
          amount: 1,
          source: CreditSource.LIKE_USAGE,
          referenceId: 'like-1',
          expiresAt: null,
          createdAt: new Date('2026-01-02T14:00:00.000Z'),
        },
        {
          id: 'cl-expired',
          transactionType: CreditTransactionType.DEBIT,
          amount: 2,
          source: CreditSource.EXPIRED,
          referenceId: 'cl-bonus-1',
          expiresAt: null,
          createdAt: new Date('2026-01-20T00:00:00.000Z'),
        },
      ],
      knownLikeIds: new Set(['like-1']),
    });

    // Should have: PaymentOrder, Subscription, standalone IAP Transaction, EXPIRED credit entry (4 total)
    expect(nodes).toHaveLength(4);

    const orderNode = nodes.find(
      (n) => n.eventType === TimelineEventType.PAYMENT_ORDER,
    )!;
    expect(orderNode.summary).toContain('txn pay_1');
    expect(orderNode.metadata).toMatchObject({
      gatewayOrderId: 'order_rzp_1',
      transactionId: 'tx-1',
      gatewayTransactionId: 'pay_1',
    });
    expect(orderNode.children).toHaveLength(3);
    expect(orderNode.children[0].actorType).toBe(TimelineActorType.USER);
    expect(orderNode.children[1].metadata).toMatchObject({
      refundId: 'ref-1',
      refundType: PaymentRefundType.MERCHANT_INITIATED,
      acquirerRef: 'ARN123',
    });
    expect(orderNode.children[2].eventType).toBe(
      TimelineEventType.ADMIN_HOLD_LIFTED,
    );
    expect(orderNode.children[2].actorType).toBe(TimelineActorType.ADMIN);

    const subNode = nodes.find(
      (n) => n.eventType === TimelineEventType.SUBSCRIPTION,
    )!;
    expect(subNode.children[0].eventType).toBe(
      TimelineEventType.SUBSCRIPTION_GRACE_PERIOD_ENTERED,
    );

    const iapNode = nodes.find(
      (n) => n.eventType === TimelineEventType.STANDALONE_TRANSACTION,
    )!;
    expect(iapNode.resourceId).toBe('tx-iap');

    const expiredNode = nodes.find(
      (n) => n.eventType === TimelineEventType.CREDITS_EXPIRED,
    )!;
    expect(expiredNode.metadata?.amount).toBe(2);
  });

  it('populates gatewayTransactionId from order.transaction on PAYMENT_ORDER and PAYMENT_CAPTURED', () => {
    const nodes = mapMonetizationEvents({
      paymentOrders: [
        {
          id: 'order-stripe-1',
          planId: 'plan-1',
          plan: { id: 'plan-1', name: '10 Likes Pack', creditsGranted: 10 },
          amount: 999,
          originalAmount: null,
          discountAmount: 0,
          currency: 'USD',
          countryCode: 'US',
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.PAID,
          gatewayOrderId: 'cs_test_123',
          transactionId: 'tx-stripe-1',
          transaction: {
            id: 'tx-stripe-1',
            gatewayTransactionId: 'pi_stripe_999',
          },
          createdAt: new Date('2026-02-01T10:00:00.000Z'),
          updatedAt: new Date('2026-02-01T10:01:00.000Z'),
          refunds: [],
          disputes: [],
          events: [
            {
              id: 'ev-cap-1',
              eventType: PaymentOrderEventType.PAYMENT_CAPTURED,
              actorType: PaymentEventActorType.WEBHOOK,
              actorId: null,
              previousStatus: PaymentOrderStatus.PENDING,
              newStatus: PaymentOrderStatus.PAID,
              gatewayEventId: 'evt_stripe_1',
              amount: 999,
              creditsDelta: 10,
              metadata: null,
              occurredAt: new Date('2026-02-01T10:01:00.000Z'),
              createdAt: new Date('2026-02-01T10:01:00.000Z'),
              refundId: null,
              disputeId: null,
            },
          ],
        },
      ],
      subscriptions: [],
      transactions: [],
      creditLedger: [],
      knownLikeIds: new Set(),
    });

    expect(nodes).toHaveLength(1);
    const orderNode = nodes[0];
    expect(orderNode.summary).toContain('txn pi_stripe_999');
    expect(orderNode.metadata?.gatewayTransactionId).toBe('pi_stripe_999');
    expect(orderNode.children[0].metadata?.gatewayTransactionId).toBe(
      'pi_stripe_999',
    );
  });
});
