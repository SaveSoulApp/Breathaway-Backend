import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  DisputeStatus,
  PaymentGateway,
  PaymentOrderStatus,
} from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ClsService } from 'nestjs-cls';

import { ParseUlidPipe } from '@common/pipes/ulid-validation.pipe';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import { ListPaymentDisputesQueryDto } from '../dto';
import { PaymentsAdminController } from '../payments-admin.controller';
import { PaymentsService } from '../payments.service';

describe('PaymentsAdminController', () => {
  let controller: PaymentsAdminController;
  let paymentsService: jest.Mocked<
    Pick<
      PaymentsService,
      | 'getOrderTimeline'
      | 'listDisputes'
      | 'resolveDisputeByAdmin'
      | 'liftDisputeHoldByAdmin'
    >
  >;

  beforeEach(async () => {
    paymentsService = {
      getOrderTimeline: jest.fn(),
      listDisputes: jest.fn(),
      resolveDisputeByAdmin: jest.fn(),
      liftDisputeHoldByAdmin: jest.fn(),
    };

    const mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      event: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsAdminController],
      providers: [
        { provide: PaymentsService, useValue: paymentsService },
        {
          provide: ClsService,
          useValue: {
            get: jest.fn().mockImplementation((key: string) => {
              if (key === 'adminEmailHash') return 'admin_hash_123';
              return undefined;
            }),
          },
        },
        {
          provide: LoggerService,
          useValue: { forContext: jest.fn().mockReturnValue(mockLogger) },
        },
      ],
    })
      .overrideGuard(AdminOidcAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(PaymentsAdminController);
  });

  it('should return full payment order timeline', async () => {
    const mockTimeline = {
      order: {
        id: 'order_1',
        userId: 'user_1',
        planId: 'plan_1',
        gateway: PaymentGateway.STRIPE,
        gatewayOrderId: 'cs_1',
        status: PaymentOrderStatus.DISPUTED,
        amount: 5000,
        currency: 'USD',
        countryCode: 'US',
        transactionId: 'tx_1',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      refunds: [],
      disputes: [],
      events: [],
    };
    paymentsService.getOrderTimeline.mockResolvedValue(mockTimeline);

    const result = await controller.getOrderTimeline('order_1');

    expect(paymentsService.getOrderTimeline).toHaveBeenCalledWith('order_1');
    expect(result).toEqual(mockTimeline);
  });

  it('should return paginated payment disputes', async () => {
    const mockResponse = {
      data: [],
      meta: {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      },
    };
    paymentsService.listDisputes.mockResolvedValue(mockResponse);

    const result = await controller.listDisputes({
      status: DisputeStatus.OPEN,
      page: 1,
      limit: 20,
    });

    expect(paymentsService.listDisputes).toHaveBeenCalledWith({
      status: DisputeStatus.OPEN,
      page: 1,
      limit: 20,
    });
    expect(result).toEqual(mockResponse);
  });

  it('should reject malformed ULIDs via ParseUlidPipe and ListPaymentDisputesQueryDto', async () => {
    const pipe = new ParseUlidPipe();
    expect(() => pipe.transform('not-a-ulid')).toThrow(BadRequestException);

    const invalidQuery = plainToInstance(ListPaymentDisputesQueryDto, {
      userId: 'invalid-user-id',
      paymentOrderId: 'bad-order-id',
    });
    const errors = await validate(invalidQuery);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });

  it('should manually resolve a dispute and lift dispute hold with admin attribution', async () => {
    paymentsService.resolveDisputeByAdmin.mockResolvedValue({
      disputeId: '01J8VXYZDISP00000000000001',
      status: DisputeStatus.WON,
    });
    paymentsService.liftDisputeHoldByAdmin.mockResolvedValue({
      disputeId: '01J8VXYZDISP00000000000001',
      accountRestored: true,
    });

    await controller.resolveDispute('01J8VXYZDISP00000000000001', {
      outcome: DisputeStatus.WON,
      reason: 'Confirmed won in Stripe dashboard',
    });
    await controller.liftDisputeHold('01J8VXYZDISP00000000000001', {
      reason: 'Bank error verified',
    });

    expect(paymentsService.resolveDisputeByAdmin).toHaveBeenCalledWith({
      disputeId: '01J8VXYZDISP00000000000001',
      outcome: DisputeStatus.WON,
      reason: 'Confirmed won in Stripe dashboard',
      gatewayNote: undefined,
      restoreAccountHold: undefined,
      adminActorId: 'admin_hash_123',
    });
    expect(paymentsService.liftDisputeHoldByAdmin).toHaveBeenCalledWith({
      disputeId: '01J8VXYZDISP00000000000001',
      reason: 'Bank error verified',
      adminActorId: 'admin_hash_123',
    });
  });
});
