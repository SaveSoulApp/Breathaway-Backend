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

import { RazorpayWebhookRequestDto } from '../../dto/request/razorpay-payment-webhook.request.dto';
import { RazorpayPaymentHandler } from '../../handlers/razorpay-payment.handler';

describe('RazorpayPaymentHandler', () => {
  let handler: RazorpayPaymentHandler;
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
    event: string,
    paymentOverrides: Record<string, unknown> = {},
  ): RazorpayWebhookRequestDto => ({
    event,
    entity: 'event',
    event_id: 'evt_12345',
    payload: {
      payment: {
        entity: {
          id: 'pay_rzp_123',
          entity: 'payment',
          amount: 49900,
          currency: 'INR',
          status: 'captured',
          order_id: 'order_rzp_456',
          ...paymentOverrides,
        },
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
        RazorpayPaymentHandler,
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: TransactionsService, useValue: transactionsService },
        { provide: PaymentsService, useValue: paymentsService },
      ],
    }).compile();

    handler = module.get(RazorpayPaymentHandler);
  });

  describe('canHandle', () => {
    it('should return true for payment.captured', () => {
      expect(handler.canHandle(mockWebhookDto('payment.captured'))).toBe(true);
    });

    it('should return false for payment.authorized (wait for payment.captured)', () => {
      expect(handler.canHandle(mockWebhookDto('payment.authorized'))).toBe(
        false,
      );
    });

    it('should return true for payment.failed', () => {
      expect(handler.canHandle(mockWebhookDto('payment.failed'))).toBe(true);
    });

    it('should return false for unhandled events like refund.created', () => {
      expect(handler.canHandle(mockWebhookDto('refund.created'))).toBe(false);
    });
  });

  describe('handle - failure events', () => {
    it('should mark order FAILED when event is payment.failed', async () => {
      // Arrange
      (prisma.paymentOrder.updateMany as jest.Mock).mockResolvedValue({
        count: 1,
      });

      // Act
      await handler.handle(mockWebhookDto('payment.failed'));

      // Assert
      expect(prisma.paymentOrder.updateMany).toHaveBeenCalledWith({
        where: {
          gatewayOrderId: 'order_rzp_456',
          gateway: PaymentGateway.RAZORPAY,
          status: PaymentOrderStatus.PENDING,
        },
        data: { status: PaymentOrderStatus.FAILED },
      });
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });
  });

  describe('handle - capture events', () => {
    it('should ignore event when payment or order ID is missing', async () => {
      // Arrange
      const dto = {
        event: 'payment.captured',
        entity: 'event',
        payload: {},
      } as RazorpayWebhookRequestDto;

      // Act
      await handler.handle(dto);

      // Assert
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should skip processing if payment was already recorded with full webhook payload', async () => {
      // Arrange
      transactionsService.findByGatewayTransaction.mockResolvedValue({
        id: 'tx_existing',
        rawPayload: { event: 'payment.captured' },
      } as any);

      // Act
      await handler.handle(mockWebhookDto('payment.captured'));

      // Assert
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
      expect(transactionsService.attachRawPayload).not.toHaveBeenCalled();
    });

    it('should attach rawPayload to existing transaction if recorded without full webhook payload', async () => {
      // Arrange
      transactionsService.findByGatewayTransaction.mockResolvedValue({
        id: 'tx_existing',
        rawPayload: null,
      } as any);

      const dto = mockWebhookDto('payment.captured');

      // Act
      await handler.handle(dto);

      // Assert
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
      expect(transactionsService.attachRawPayload).toHaveBeenCalledWith(
        'tx_existing',
        dto,
      );
    });

    it('should do nothing if PaymentOrder is not found', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(null);

      // Act
      await handler.handle(mockWebhookDto('payment.captured'));

      // Assert
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should do nothing if PaymentOrder is already PAID', async () => {
      // Arrange
      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue({
        id: 'order_1',
        status: PaymentOrderStatus.PAID,
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
      });

      // Act
      await handler.handle(mockWebhookDto('payment.captured'));

      // Assert
      expect(paymentsService.fulfil).not.toHaveBeenCalled();
    });

    it('should call paymentsService.fulfil on valid captured payment', async () => {
      // Arrange
      const mockOrder = {
        id: 'order_1',
        userId: 'user_1',
        planId: 'plan_1',
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
      };

      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(mockOrder);

      // Act
      await handler.handle(mockWebhookDto('payment.captured'));

      // Assert
      expect(paymentsService.fulfil).toHaveBeenCalledWith(
        expect.objectContaining({
          order: expect.objectContaining({
            id: 'order_1',
            userId: 'user_1',
          }),
          gatewayPaymentId: 'pay_rzp_123',
          gatewayOrderId: 'order_rzp_456',
          rawPayload: expect.objectContaining({
            event: 'payment.captured',
          }),
        }),
      );
    });

    it('should catch P2002 error gracefully on concurrent race', async () => {
      // Arrange
      const mockOrder = {
        id: 'order_1',
        userId: 'user_1',
        planId: 'plan_1',
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
      };

      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      paymentsService.fulfil.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Duplicate key', {
          code: 'P2002',
          clientVersion: '7.8.0',
        }),
      );

      // Act & Assert — should not throw
      await expect(
        handler.handle(mockWebhookDto('payment.captured')),
      ).resolves.not.toThrow();
    });

    it('should rethrow non-duplicate unexpected errors so webhook is retried', async () => {
      // Arrange
      const mockOrder = {
        id: 'order_1',
        userId: 'user_1',
        planId: 'plan_1',
        amount: 49900,
        currency: 'INR',
        countryCode: 'IN',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PENDING,
        plan: { id: 'plan_1', creditsGranted: 10, validityDays: 30 },
      };

      (prisma.paymentOrder.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      paymentsService.fulfil.mockRejectedValue(new Error('Database offline'));

      // Act & Assert
      await expect(
        handler.handle(mockWebhookDto('payment.captured')),
      ).rejects.toThrow('Database offline');
    });
  });

  describe('handle - refund and dispute events', () => {
    it('should recognize refund.processed and payment.dispute.* in canHandle', () => {
      expect(handler.canHandle(mockWebhookDto('refund.processed'))).toBe(true);
      expect(handler.canHandle(mockWebhookDto('payment.dispute.created'))).toBe(
        true,
      );
      expect(handler.canHandle(mockWebhookDto('payment.dispute.won'))).toBe(
        true,
      );
      expect(handler.canHandle(mockWebhookDto('payment.dispute.lost'))).toBe(
        true,
      );
      expect(handler.canHandle(mockWebhookDto('constructor'))).toBe(false);
      expect(handler.canHandle(mockWebhookDto('toString'))).toBe(false);
    });

    it('should route refund.processed to paymentsService.processRefund', async () => {
      await handler.handle({
        event: 'refund.processed',
        entity: 'event',
        event_id: 'evt_rzp_ref',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_123',
              payment_id: 'pay_rzp_123',
              amount: 49900,
              currency: 'INR',
              status: 'processed',
              created_at: 1700000000,
            },
          },
        },
      });

      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.RAZORPAY,
          gatewayRefundId: 'rfnd_123',
          gatewayPaymentId: 'pay_rzp_123',
          amount: 49900,
          currency: 'INR',
        }),
      );
    });

    it('should route payment.dispute.created, won, and lost to processDispute', async () => {
      await handler.handle({
        event: 'payment.dispute.created',
        entity: 'event',
        event_id: 'evt_rzp_disp_1',
        payload: {
          dispute: {
            entity: {
              id: 'disp_123',
              payment_id: 'pay_rzp_123',
              amount: 49900,
              currency: 'INR',
              reason_code: 'chargeback',
            },
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gateway: PaymentGateway.RAZORPAY,
          gatewayDisputeId: 'disp_123',
          action: 'OPEN',
          gatewayPaymentId: 'pay_rzp_123',
        }),
      );

      await handler.handle({
        event: 'payment.dispute.won',
        entity: 'event',
        payload: {
          dispute: {
            entity: {
              id: 'disp_123',
              payment_id: 'pay_rzp_123',
            },
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'disp_123',
          action: 'WON',
        }),
      );

      await handler.handle({
        event: 'payment.dispute.lost',
        entity: 'event',
        payload: {
          dispute: {
            entity: {
              id: 'disp_123',
              payment_id: 'pay_rzp_123',
            },
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'disp_123',
          action: 'LOST',
        }),
      );
    });

    it('should capture Razorpay UPI method, acquirer_data UTR, and dispute respond_by', async () => {
      await handler.handle({
        event: 'refund.processed',
        entity: 'event',
        event_id: 'evt_rzp_ref_upi',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_upi_1',
              payment_id: 'pay_upi_1',
              amount: 49900,
              currency: 'INR',
              status: 'processed',
              acquirer_data: { utr: 'UTR123456789' },
            },
          },
        },
      });

      expect(paymentsService.processRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayRefundId: 'rfnd_upi_1',
          acquirerRef: 'UTR123456789',
        }),
      );

      await handler.handle({
        event: 'payment.dispute.under_review',
        entity: 'event',
        event_id: 'evt_rzp_disp_ur',
        payload: {
          payment: {
            entity: {
              id: 'pay_upi_1',
              entity: 'payment',
              amount: 49900,
              currency: 'INR',
              status: 'captured',
              order_id: 'order_upi_1',
              method: 'upi',
            },
          },
          dispute: {
            entity: {
              id: 'disp_upi_1',
              payment_id: 'pay_upi_1',
              amount: 49900,
              currency: 'INR',
              status: 'under_review',
              respond_by: 1790000000,
            },
          },
        },
      });

      expect(paymentsService.processDispute).toHaveBeenCalledWith(
        expect.objectContaining({
          gatewayDisputeId: 'disp_upi_1',
          action: 'UPDATE',
          paymentMethod: 'upi',
          respondBy: new Date(1790000000 * 1000),
        }),
      );
    });
  });
});
