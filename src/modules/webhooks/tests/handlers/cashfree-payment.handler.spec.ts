import { LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import {
  createPrismaMock,
  MockPrismaService,
} from '@infrastructure/database/tests/mocks/prisma.mock';
import { PaymentsService } from '@modules/payments/payments.service';
import { TransactionsService } from '@modules/transactions/transactions.service';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentGateway, PaymentOrderStatus, Prisma } from '@prisma/client';

import { CashfreeWebhookRequestDto } from '../../dto/request/cashfree-payment-webhook.request.dto';
import { CashfreePaymentHandler } from '../../handlers/cashfree-payment.handler';

describe('CashfreePaymentHandler', () => {
  let handler: CashfreePaymentHandler;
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

  const mockWebhookDto = (
    eventType: string,
    overrides: Record<string, unknown> = {},
  ): CashfreeWebhookRequestDto => ({
    type: eventType,
    event_type: eventType,
    event_time: '2026-10-08T12:00:00Z',
    data: {
      order: {
        order_id: 'rcpt_cf_123',
        order_amount: 399.0,
        order_currency: 'INR',
      },
      payment: {
        cf_payment_id: '987654321',
        payment_status: 'SUCCESS',
        payment_amount: 399.0,
        payment_currency: 'INR',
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
        CashfreePaymentHandler,
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: TransactionsService, useValue: transactionsService },
        { provide: PaymentsService, useValue: paymentsService },
      ],
    }).compile();

    handler = module.get(CashfreePaymentHandler);
  });

  describe('canHandle', () => {
    it('should return true for PAYMENT_SUCCESS_WEBHOOK', () => {
      expect(handler.canHandle(mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK'))).toBe(
        true,
      );
    });

    it('should return true for ORDER_PAID', () => {
      expect(handler.canHandle(mockWebhookDto('ORDER_PAID'))).toBe(true);
    });

    it('should return true for PAYMENT_FAILED_WEBHOOK', () => {
      expect(handler.canHandle(mockWebhookDto('PAYMENT_FAILED_WEBHOOK'))).toBe(
        true,
      );
    });

    it('should return true for PAYMENT_USER_DROPPED_WEBHOOK', () => {
      expect(
        handler.canHandle(mockWebhookDto('PAYMENT_USER_DROPPED_WEBHOOK')),
      ).toBe(true);
    });

    it('should return true when only type is present (without event_type)', () => {
      const dto: CashfreeWebhookRequestDto = {
        type: 'PAYMENT_SUCCESS_WEBHOOK',
      };
      expect(handler.canHandle(dto)).toBe(true);
    });

    it('should return false for unhandled events like REFUND_SUCCESS', () => {
      expect(handler.canHandle(mockWebhookDto('REFUND_SUCCESS'))).toBe(false);
    });
  });

  describe('handle - failure events', () => {
    it('should mark the PaymentOrder as FAILED on PAYMENT_FAILED_WEBHOOK', async () => {
      const dto = mockWebhookDto('PAYMENT_FAILED_WEBHOOK');

      await handler.handle(dto);

      expect(prisma.paymentOrder.updateMany).toHaveBeenCalledWith({
        where: {
          gatewayOrderId: 'rcpt_cf_123',
          gateway: PaymentGateway.CASHFREE,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: PaymentOrderStatus.FAILED },
      });
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should swallow and log error if marking payment order as FAILED fails', async () => {
      prisma.paymentOrder.updateMany.mockRejectedValueOnce(
        new Error('DB failure on updateMany'),
      );
      const dto = mockWebhookDto('PAYMENT_FAILED_WEBHOOK');

      await expect(handler.handle(dto)).resolves.not.toThrow();
    });
  });

  describe('handle - capture events', () => {
    it('should skip fulfillment if payment was already processed (idempotency check)', async () => {
      transactionsService.findByGatewayTransaction.mockResolvedValueOnce({
        id: 'tx_existing_123',
        rawPayload: { event_type: 'PAYMENT_SUCCESS_WEBHOOK' },
      } as any);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');
      await handler.handle(dto);

      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should skip fulfillment if PaymentOrder is not found in database', async () => {
      prisma.paymentOrder.findFirst.mockResolvedValueOnce(null);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');
      await handler.handle(dto);

      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should skip fulfillment if PaymentOrder is already PAID', async () => {
      prisma.paymentOrder.findFirst.mockResolvedValueOnce({
        id: 'order_123',
        status: PaymentOrderStatus.PAID,
      } as any);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');
      await handler.handle(dto);

      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should fulfill order and grant credits on valid PAYMENT_SUCCESS_WEBHOOK', async () => {
      const mockOrder = {
        id: 'order_ulid_123',
        userId: 'user_ulid_456',
        planId: 'plan_1',
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        status: PaymentOrderStatus.PENDING,
      };

      prisma.paymentOrder.findFirst.mockResolvedValueOnce(mockOrder as any);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');
      await handler.handle(dto);

      expect(paymentsService.fulfil).toHaveBeenCalledWith({
        order: {
          id: mockOrder.id,
          userId: mockOrder.userId,
          planId: mockOrder.planId,
          plan: mockOrder.plan,
          amount: mockOrder.amount,
          currency: mockOrder.currency,
          countryCode: mockOrder.countryCode,
          gateway: mockOrder.gateway,
        },
        gatewayPaymentId: '987654321',
        gatewayOrderId: 'rcpt_cf_123',
        ctx: expect.any(Object),
        rawPayload: dto,
      });
    });

    it('should handle P2002 duplicate error gracefully without propagating', async () => {
      const mockOrder = {
        id: 'order_ulid_123',
        userId: 'user_ulid_456',
        planId: 'plan_1',
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        status: PaymentOrderStatus.PENDING,
      };

      prisma.paymentOrder.findFirst.mockResolvedValueOnce(mockOrder as any);

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        { code: 'P2002', clientVersion: '7.8.0' },
      );
      paymentsService.fulfil.mockRejectedValueOnce(p2002Error);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');

      await expect(handler.handle(dto)).resolves.not.toThrow();
    });

    it('should rethrow unexpected non-duplicate error so gateway can retry', async () => {
      const mockOrder = {
        id: 'order_ulid_123',
        userId: 'user_ulid_456',
        planId: 'plan_1',
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
        amount: 39900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.CASHFREE,
        status: PaymentOrderStatus.PENDING,
      };

      prisma.paymentOrder.findFirst.mockResolvedValueOnce(mockOrder as any);

      const unexpectedError = new Error('Database connection dropped');
      paymentsService.fulfil.mockRejectedValueOnce(unexpectedError);

      const dto = mockWebhookDto('PAYMENT_SUCCESS_WEBHOOK');

      await expect(handler.handle(dto)).rejects.toThrow(
        'Database connection dropped',
      );
    });
  });

  describe('handle - refund and dispute events', () => {
    it('should recognize REFUND_STATUS_WEBHOOK and DISPUTE_STATUS_WEBHOOK in canHandle', () => {
      expect(handler.canHandle(mockWebhookDto('REFUND_STATUS_WEBHOOK'))).toBe(
        true,
      );
      expect(handler.canHandle(mockWebhookDto('DISPUTE_STATUS_WEBHOOK'))).toBe(
        true,
      );
    });

    it('should route REFUND_STATUS_WEBHOOK with SUCCESS to processRefund and ignore PENDING', async () => {
      await handler.handle({
        type: 'REFUND_STATUS_WEBHOOK',
        data: {
          refund: {
            cf_refund_id: 'cf_ref_1',
            cf_payment_id: '987654321',
            order_id: 'rcpt_cf_123',
            refund_amount: 199.5,
            refund_currency: 'INR',
            refund_status: 'PENDING',
          },
        },
      });
      expect(paymentsService.processRefund).not.toHaveBeenCalled();

      await handler.handle({
        type: 'REFUND_STATUS_WEBHOOK',
        data: {
          refund: {
            cf_refund_id: 'cf_ref_1',
            cf_payment_id: '987654321',
            order_id: 'rcpt_cf_123',
            refund_amount: 199.5,
            refund_currency: 'INR',
            refund_status: 'SUCCESS',
            refund_note: 'Customer requested',
          },
        },
      });

      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.CASHFREE,
          gatewayRefundId: 'cf_ref_1',
          gatewayPaymentId: '987654321',
          gatewayOrderId: 'rcpt_cf_123',
          amount: 19950,
          currency: 'INR',
          reason: 'Customer requested',
        }),
      );
    });

    it('should route DISPUTE_STATUS_WEBHOOK statuses to processDispute OPEN/WON/LOST', async () => {
      await handler.handle({
        type: 'DISPUTE_STATUS_WEBHOOK',
        data: {
          dispute: {
            dispute_id: 'cf_disp_1',
            dispute_status: 'DISPUTE_CREATED',
            cf_payment_id: '987654321',
            order_id: 'rcpt_cf_123',
            dispute_amount: 399,
            dispute_amount_currency: 'INR',
            reason_description: 'Unauthorized transaction',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.CASHFREE,
          gatewayDisputeId: 'cf_disp_1',
          action: 'OPEN',
          amount: 39900,
        }),
      );

      await handler.handle({
        type: 'DISPUTE_STATUS_WEBHOOK',
        data: {
          dispute: {
            dispute_id: 'cf_disp_1',
            dispute_status: 'CLOSED_IN_FAVOR_OF_MERCHANT',
            cf_payment_id: '987654321',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'cf_disp_1',
          action: 'WON',
        }),
      );

      await handler.handle({
        type: 'DISPUTE_STATUS_WEBHOOK',
        data: {
          dispute: {
            dispute_id: 'cf_disp_1',
            dispute_status: 'DISPUTE_LOST',
            cf_payment_id: '987654321',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'cf_disp_1',
          action: 'LOST',
        }),
      );
    });

    it('should fall back to current Date when Cashfree webhook carries a malformed timestamp', async () => {
      await handler.handle({
        type: 'REFUND_STATUS_WEBHOOK',
        event_time: 'not-a-valid-date',
        data: {
          refund: {
            cf_refund_id: 'cf_ref_bad_ts',
            cf_payment_id: '987654321',
            refund_amount: 100,
            refund_currency: 'INR',
            refund_status: 'SUCCESS',
          },
        },
      });

      const callArg = paymentsService.processRefund.mock.calls[0][0];
      expect(callArg.occurredAt).toBeInstanceOf(Date);
      expect(Number.isNaN(callArg.occurredAt!.getTime())).toBe(false);
    });

    it('should handle official Cashfree DISPUTE_CREATED / DISPUTE_UPDATED / DISPUTE_CLOSED with data.order_details', async () => {
      expect(handler.canHandle(mockWebhookDto('DISPUTE_CREATED'))).toBe(true);
      expect(handler.canHandle(mockWebhookDto('DISPUTE_UPDATED'))).toBe(true);
      expect(handler.canHandle(mockWebhookDto('DISPUTE_CLOSED'))).toBe(true);

      await handler.handle({
        type: 'DISPUTE_CREATED',
        data: {
          dispute: {
            dispute_id: 'cf_official_1',
            dispute_type: 'CHARGEBACK',
            dispute_status: 'DISPUTE_CREATED',
            dispute_amount: 399,
            dispute_amount_currency: 'INR',
            reason_code: '1402',
            reason_description: 'Duplicate Processing',
            respond_by: '2027-01-05T23:59:59+05:30',
          },
          order_details: {
            order_id: 'rcpt_cf_official',
            cf_payment_id: '885473311',
            payment_group: 'upi',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.CASHFREE,
          gatewayDisputeId: 'cf_official_1',
          action: 'OPEN',
          gatewayPaymentId: '885473311',
          gatewayOrderId: 'rcpt_cf_official',
          paymentMethod: 'upi',
          amount: 39900,
        }),
      );

      await handler.handle({
        type: 'DISPUTE_CLOSED',
        data: {
          dispute: {
            dispute_id: 'cf_official_1',
            dispute_status: 'DISPUTE_MERCHANT_WON',
          },
          order_details: {
            order_id: 'rcpt_cf_official',
            cf_payment_id: '885473311',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'cf_official_1',
          action: 'WON',
          gatewayStatus: 'DISPUTE_MERCHANT_WON',
        }),
      );

      await handler.handle({
        type: 'DISPUTE_CLOSED',
        data: {
          dispute: {
            dispute_id: 'cf_official_2',
            dispute_status: 'DISPUTE_MERCHANT_ACCEPTED',
          },
          order_details: {
            order_id: 'rcpt_cf_official_2',
            cf_payment_id: '885473312',
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'cf_official_2',
          action: 'LOST',
          gatewayStatus: 'DISPUTE_MERCHANT_ACCEPTED',
        }),
      );
    });
  });
});
