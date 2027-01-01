import { Test, TestingModule } from '@nestjs/testing';
import { PaymentGateway, PaymentOrderStatus, Prisma } from '@prisma/client';

import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { StripeGateway } from '@modules/payments/gateways/stripe/stripe.gateway';
import { PaymentsService } from '@modules/payments/payments.service';
import { TransactionsService } from '@modules/transactions/transactions.service';

import { StripeWebhookRequestDto } from '../../dto/request/stripe-payment-webhook.request.dto';
import { StripePaymentHandler } from '../../handlers/stripe-payment.handler';

describe('StripePaymentHandler', () => {
  let handler: StripePaymentHandler;
  let prisma: MockPrismaService;
  let transactionsService: jest.Mocked<
    Pick<TransactionsService, 'findByGatewayTransaction' | 'attachRawPayload'>
  >;
  let paymentsService: jest.Mocked<
    Pick<
      PaymentsService,
      'fulfil' | 'processRefund' | 'processDispute' | 'recordOrderEvent'
    >
  >;
  let stripeGateway: jest.Mocked<
    Pick<
      StripeGateway,
      | 'resolvePaymentIntentFromCharge'
      | 'fromStripeUnitAmount'
      | 'listSucceededRefundsForCharge'
    >
  >;

  const mockWebhookDto = (
    type: string,
    overrides: Record<string, unknown> = {},
  ): StripeWebhookRequestDto => ({
    id: 'evt_stripe_123',
    type,
    data: {
      object: {
        id: 'cs_test_123',
        payment_intent: 'pi_test_456',
        payment_status: 'paid',
        status: 'complete',
        client_reference_id: 'rcpt_stripe_123',
        amount_total: 39900,
        currency: 'inr',
        ...overrides,
      },
    },
  });

  beforeEach(async () => {
    prisma = createPrismaMock();

    transactionsService = {
      findByGatewayTransaction: jest.fn().mockResolvedValue(null),
      attachRawPayload: jest.fn().mockResolvedValue(undefined),
    };

    paymentsService = {
      fulfil: jest.fn().mockResolvedValue(10),
      processRefund: jest.fn().mockResolvedValue(undefined),
      processDispute: jest.fn().mockResolvedValue(undefined),
      recordOrderEvent: jest.fn().mockResolvedValue(undefined),
    };

    stripeGateway = {
      resolvePaymentIntentFromCharge: jest.fn().mockResolvedValue(null),
      fromStripeUnitAmount: jest.fn((amount: number, currency?: string) => {
        const code = (currency ?? '').toUpperCase();
        if (code === 'JPY' || code === 'KRW') return Math.round(amount * 100);
        if (code === 'KWD' || code === 'BHD') return Math.round(amount / 10);
        return amount;
      }),
      listSucceededRefundsForCharge: jest.fn().mockResolvedValue([]),
    };

    (prisma.$transaction as jest.Mock).mockImplementation(async (callback) =>
      callback(prisma),
    );

    const mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StripePaymentHandler,
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: TransactionsService, useValue: transactionsService },
        { provide: PaymentsService, useValue: paymentsService },
        { provide: StripeGateway, useValue: stripeGateway },
      ],
    }).compile();

    handler = module.get(StripePaymentHandler);
  });

  describe('canHandle', () => {
    it('should return true for checkout.session.completed', () => {
      expect(
        handler.canHandle(mockWebhookDto('checkout.session.completed')),
      ).toBe(true);
    });

    it('should return true for checkout.session.async_payment_succeeded', () => {
      expect(
        handler.canHandle(
          mockWebhookDto('checkout.session.async_payment_succeeded'),
        ),
      ).toBe(true);
    });

    it('should return true for checkout.session.async_payment_failed', () => {
      expect(
        handler.canHandle(
          mockWebhookDto('checkout.session.async_payment_failed'),
        ),
      ).toBe(true);
    });

    it('should return true for checkout.session.expired', () => {
      expect(
        handler.canHandle(mockWebhookDto('checkout.session.expired')),
      ).toBe(true);
    });

    it('should return false for unhandled events like payment_intent.succeeded', () => {
      expect(
        handler.canHandle(mockWebhookDto('payment_intent.succeeded')),
      ).toBe(false);
    });
  });

  describe('handle - failure and expiration events', () => {
    it('should mark PENDING order FAILED on checkout.session.async_payment_failed', async () => {
      const dto = mockWebhookDto('checkout.session.async_payment_failed', {
        payment_status: 'unpaid',
      });

      await handler.handle(dto);

      expect(prisma.paymentOrder.updateMany).toHaveBeenCalledWith({
        where: {
          gatewayOrderId: 'cs_test_123',
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: PaymentOrderStatus.FAILED },
      });
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should mark PENDING order EXPIRED on checkout.session.expired', async () => {
      const dto = mockWebhookDto('checkout.session.expired', {
        payment_status: 'unpaid',
        status: 'expired',
      });

      await handler.handle(dto);

      expect(prisma.paymentOrder.updateMany).toHaveBeenCalledWith({
        where: {
          gatewayOrderId: 'cs_test_123',
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: PaymentOrderStatus.EXPIRED },
      });
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });
  });

  describe('handle - capture events', () => {
    it('should skip fulfillment if checkout.session.completed is not yet paid', async () => {
      const dto = mockWebhookDto('checkout.session.completed', {
        payment_status: 'unpaid',
      });

      await handler.handle(dto);

      expect(
        transactionsService.findByGatewayTransaction,
      ).not.toHaveBeenCalled();
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should skip fulfillment and attach rawPayload if transaction already exists without type', async () => {
      transactionsService.findByGatewayTransaction.mockResolvedValueOnce({
        id: 'tx_existing_123',
        rawPayload: { gateway: 'STRIPE', method: 'client_verify_poll' },
      } as any);

      const dto = mockWebhookDto('checkout.session.completed');

      await handler.handle(dto);

      expect(transactionsService.attachRawPayload).toHaveBeenCalledWith(
        'tx_existing_123',
        dto,
      );
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should fulfil the PaymentOrder when session is paid and order is PENDING', async () => {
      const mockOrder = {
        id: 'order_ulid_123',
        userId: 'user_ulid_123',
        planId: 'plan_ulid_123',
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.STRIPE,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_ulid_123', creditsGranted: 10 },
      };
      prisma.paymentOrder.findUnique.mockResolvedValueOnce(mockOrder as any);

      const dto = mockWebhookDto('checkout.session.completed');

      await handler.handle(dto);

      expect(prisma.paymentOrder.findUnique).toHaveBeenCalledWith({
        where: {
          gateway_gatewayOrderId: {
            gateway: PaymentGateway.STRIPE,
            gatewayOrderId: 'cs_test_123',
          },
        },
        include: {
          plan: {
            select: { id: true, creditsGranted: true },
          },
        },
      });
      expect(paymentsService.fulfil).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayPaymentId: 'pi_test_456',
          gatewayOrderId: 'cs_test_123',
          rawPayload: dto,
        }),
      );
    });

    it('should fall back to sessionId when paid session has null payment_intent', async () => {
      prisma.paymentOrder.findUnique.mockResolvedValueOnce({
        id: 'order_ulid_zero',
        userId: 'user_ulid_123',
        planId: 'plan_ulid_123',
        amount: 0,
        currency: 'USD',
        countryCode: 'US',
        gateway: PaymentGateway.STRIPE,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_ulid_123', creditsGranted: 10 },
      } as any);

      const dto = mockWebhookDto('checkout.session.completed', {
        payment_intent: null,
        payment_status: 'paid',
      });

      await handler.handle(dto);

      expect(paymentsService.fulfil).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayPaymentId: 'cs_test_123',
          gatewayOrderId: 'cs_test_123',
        }),
      );
    });

    it('should skip fulfillment and log error when paid session targets a non-PENDING order', async () => {
      prisma.paymentOrder.findUnique.mockResolvedValueOnce({
        id: 'order_ulid_expired',
        userId: 'user_ulid_123',
        planId: 'plan_ulid_123',
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.STRIPE,
        status: PaymentOrderStatus.EXPIRED,
        plan: { id: 'plan_ulid_123', creditsGranted: 10 },
      } as any);

      await handler.handle(mockWebhookDto('checkout.session.completed'));

      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should swallow P2002 duplicate errors on concurrent webhook deliveries', async () => {
      prisma.paymentOrder.findUnique.mockResolvedValueOnce({
        id: 'order_ulid_123',
        userId: 'user_ulid_123',
        planId: 'plan_ulid_123',
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.STRIPE,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_ulid_123', creditsGranted: 10 },
      } as any);

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: '7.8.0' },
      );
      paymentsService.fulfil.mockRejectedValueOnce(p2002Error);

      await expect(
        handler.handle(mockWebhookDto('checkout.session.completed')),
      ).resolves.not.toThrow();
    });
  });

  describe('handle - refund and dispute events', () => {
    it('should recognize charge.refunded, charge.dispute.created, and charge.dispute.closed in canHandle', () => {
      expect(handler.canHandle(mockWebhookDto('charge.refunded'))).toBe(true);
      expect(handler.canHandle(mockWebhookDto('charge.dispute.created'))).toBe(
        true,
      );
      expect(handler.canHandle(mockWebhookDto('charge.dispute.closed'))).toBe(
        true,
      );
    });

    it('should route charge.refunded to paymentsService.processRefund', async () => {
      const dto: StripeWebhookRequestDto = {
        id: 'evt_ref_1',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_123',
            payment_intent: 'pi_123',
            amount: 39900,
            amount_refunded: 39900,
            currency: 'usd',
            refunds: {
              data: [
                {
                  id: 're_123',
                  amount: 39900,
                  currency: 'usd',
                  reason: 'requested_by_customer',
                  status: 'succeeded',
                  created: 1700000000,
                },
              ],
            },
          },
        },
      };

      await handler.handle(dto);

      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.STRIPE,
          gatewayRefundId: 're_123',
          gatewayPaymentId: 'pi_123',
          amount: 39900,
          currency: 'usd',
          reason: 'requested_by_customer',
        }),
      );
    });

    it('should process all succeeded refunds chronologically when charge.refunded carries multiple items', async () => {
      const dto: StripeWebhookRequestDto = {
        id: 'evt_ref_batch',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_123',
            payment_intent: 'pi_123',
            amount: 39900,
            amount_refunded: 39900,
            currency: 'usd',
            refunds: {
              data: [
                {
                  id: 're_second',
                  amount: 19900,
                  currency: 'usd',
                  status: 'succeeded',
                  created: 1700000200,
                },
                {
                  id: 're_first',
                  amount: 20000,
                  currency: 'usd',
                  status: 'succeeded',
                  created: 1700000100,
                },
              ],
            },
          },
        },
      };

      await handler.handle(dto);

      expect(paymentsService.processRefund).toHaveBeenCalledTimes(2);
      expect(paymentsService.processRefund).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ gatewayRefundId: 're_first', amount: 20000 }),
      );
      expect(paymentsService.processRefund).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          gatewayRefundId: 're_second',
          amount: 19900,
        }),
      );
    });

    it('should route charge.dispute.created and charge.dispute.closed (won/lost) to processDispute', async () => {
      await handler.handle({
        id: 'evt_disp_open',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_123',
            payment_intent: 'pi_123',
            amount: 39900,
            currency: 'usd',
            reason: 'fraudulent',
            status: 'needs_response',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.STRIPE,
          gatewayDisputeId: 'dp_123',
          action: 'OPEN',
          gatewayPaymentId: 'pi_123',
        }),
      );

      await handler.handle({
        id: 'evt_disp_won',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_123',
            payment_intent: 'pi_123',
            amount: 39900,
            currency: 'usd',
            status: 'won',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_123',
          action: 'WON',
        }),
      );

      await handler.handle({
        id: 'evt_disp_lost',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_123',
            payment_intent: 'pi_123',
            amount: 39900,
            currency: 'usd',
            status: 'lost',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_123',
          action: 'LOST',
        }),
      );
    });

    it('should resolve PaymentIntent from Stripe charge when dispute payload omits payment_intent', async () => {
      stripeGateway.resolvePaymentIntentFromCharge.mockResolvedValueOnce(
        'pi_resolved_999',
      );

      await handler.handle({
        id: 'evt_disp_charge_only',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_charge_only',
            charge: 'ch_999',
            amount: 39900,
            currency: 'usd',
            reason: 'fraudulent',
            status: 'needs_response',
          },
        },
      });

      expect(stripeGateway.resolvePaymentIntentFromCharge).toHaveBeenCalledWith(
        'ch_999',
      );
      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_charge_only',
          gatewayPaymentId: 'pi_resolved_999',
          action: 'OPEN',
        }),
      );
    });

    it('should normalize zero-decimal JPY refund and dispute amounts to internal price * 100 units', async () => {
      await handler.handle({
        id: 'evt_jpy_refund',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_jpy',
            payment_intent: 'pi_jpy',
            amount: 500,
            amount_refunded: 500,
            currency: 'jpy',
            refunds: {
              data: [
                {
                  id: 're_jpy_1',
                  amount: 500,
                  currency: 'jpy',
                  status: 'succeeded',
                  created: 1700000100,
                },
              ],
            },
          },
        },
      });

      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayRefundId: 're_jpy_1',
          amount: 50000,
          currency: 'jpy',
        }),
      );

      await handler.handle({
        id: 'evt_jpy_dispute',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_jpy_1',
            payment_intent: 'pi_jpy',
            amount: 500,
            currency: 'jpy',
            status: 'needs_response',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_jpy_1',
          amount: 50000,
          currency: 'jpy',
        }),
      );
    });

    it('should paginate succeeded refunds via StripeGateway when refunds.has_more is true', async () => {
      stripeGateway.listSucceededRefundsForCharge.mockResolvedValueOnce([
        {
          id: 're_11',
          amount: 1000,
          currency: 'usd',
          status: 'succeeded',
          created: 1700000500,
        },
      ]);

      await handler.handle({
        id: 'evt_ref_more',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_more',
            payment_intent: 'pi_more',
            amount: 20000,
            amount_refunded: 1000,
            currency: 'usd',
            refunds: {
              has_more: true,
              data: [
                {
                  id: 're_1',
                  amount: 500,
                  currency: 'usd',
                  status: 'succeeded',
                  created: 1700000100,
                },
              ],
            },
          },
        },
      });

      expect(stripeGateway.listSucceededRefundsForCharge).toHaveBeenCalledWith(
        'ch_more',
      );
      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayRefundId: 're_11', amount: 1000 }),
      );
    });

    it('should route Stripe warning_needs_response inquiries to INQUIRY_OPEN and warning_closed to INQUIRY_CLOSED', async () => {
      await handler.handle({
        id: 'evt_inq_open',
        type: 'charge.dispute.created',
        data: {
          object: {
            id: 'dp_inq_stripe',
            payment_intent: 'pi_inq_1',
            amount: 39900,
            currency: 'usd',
            status: 'warning_needs_response',
            evidence_details: { due_by: 1790000000 },
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_inq_stripe',
          action: 'INQUIRY_OPEN',
          disputeType: 'INQUIRY',
          gatewayStatus: 'warning_needs_response',
          respondBy: new Date(1790000000 * 1000),
        }),
      );

      await handler.handle({
        id: 'evt_inq_close',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_inq_stripe',
            payment_intent: 'pi_inq_1',
            amount: 39900,
            currency: 'usd',
            status: 'warning_closed',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'dp_inq_stripe',
          action: 'INQUIRY_CLOSED',
          disputeType: 'INQUIRY',
        }),
      );
    });

    it('should propagate Stripe listSucceededRefundsForCharge error when has_more is true so Stripe retries', async () => {
      stripeGateway.listSucceededRefundsForCharge.mockRejectedValueOnce(
        new Error('Stripe API 429'),
      );

      await expect(
        handler.handle({
          id: 'evt_ref_more_fail',
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_more_fail',
              payment_intent: 'pi_more_fail',
              amount: 20000,
              amount_refunded: 1000,
              currency: 'usd',
              refunds: { has_more: true, data: [] },
            },
          },
        }),
      ).rejects.toThrow('Stripe API 429');
    });

    it('should list refunds via StripeGateway when charge.refunded omits refunds.data so refund ID is not keyed by charge.id', async () => {
      stripeGateway.listSucceededRefundsForCharge.mockResolvedValueOnce([
        {
          id: 're_fetched_1',
          amount: 39900,
          currency: 'usd',
          status: 'succeeded',
          created: 1700000100,
        },
      ]);

      await handler.handle({
        id: 'evt_ref_empty_data',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_empty',
            payment_intent: 'pi_empty',
            amount: 39900,
            amount_refunded: 39900,
            currency: 'usd',
            refunds: { data: [] },
          },
        },
      });

      expect(stripeGateway.listSucceededRefundsForCharge).toHaveBeenCalledWith(
        'ch_empty',
      );
      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayRefundId: 're_fetched_1',
          amount: 39900,
        }),
      );
    });

    it('should propagate Stripe charge lookup failures on charge.dispute.created so Stripe retries', async () => {
      stripeGateway.resolvePaymentIntentFromCharge.mockRejectedValueOnce(
        new Error('Stripe API timeout'),
      );

      await expect(
        handler.handle({
          id: 'evt_disp_err',
          type: 'charge.dispute.created',
          data: {
            object: {
              id: 'dp_err',
              charge: 'ch_err',
              amount: 39900,
              currency: 'usd',
              status: 'needs_response',
            },
          },
        }),
      ).rejects.toThrow('Stripe API timeout');
    });
  });
});
