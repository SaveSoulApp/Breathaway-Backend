import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ClsService } from 'nestjs-cls';

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { ParseUlidPipe } from '@common/pipes/ulid-validation.pipe';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import {
  LiftDisputeHoldRequestDto,
  LiftDisputeHoldResponseDto,
  ListPaymentDisputesQueryDto,
  PaginatedPaymentDisputesResponseDto,
  PaymentOrderTimelineResponseDto,
  ResolvePaymentDisputeRequestDto,
  ResolvePaymentDisputeResponseDto,
} from './dto';
import { PaymentsService } from './payments.service';

/**
 * Administrative read-only controller for inspecting full `PaymentOrder`
 * event timelines (refunds, disputes, credit clawbacks, like invalidations,
 * account holds) and paginated payment disputes.
 */
@ApiTags('Admin - Payments')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'admin/payments',
  version: ['1'],
})
export class PaymentsAdminController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly paymentsService: PaymentsService,
    private readonly cls: ClsService,
  ) {
    super(logger);
  }

  /**
   * Returns the complete chronological lifecycle timeline for a `PaymentOrder`.
   */
  @Get('orders/:orderId/timeline')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get payment order lifecycle timeline',
    description:
      'Returns the PaymentOrder summary, linked refunds, disputes, and chronological PaymentOrderEvent records.',
  })
  @ApiParam({
    name: 'orderId',
    description: 'Internal ULID of the PaymentOrder.',
    example: '01J8VXYZ1234ABCDEFGHJKMNPQ',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Payment order timeline retrieved.',
    type: PaymentOrderTimelineResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Payment order not found.',
  })
  @SerializeExpose(PaymentOrderTimelineResponseDto)
  async getOrderTimeline(
    @Param('orderId', ParseUlidPipe) orderId: string,
  ): Promise<PaymentOrderTimelineResponseDto> {
    return this.paymentsService.getOrderTimeline(orderId);
  }

  /**
   * Lists paginated payment disputes across all web payment orders.
   */
  @Get('disputes')
  @RequireAdminTotp('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List payment disputes',
    description:
      'Returns paginated payment disputes filterable by status (OPEN, WON, LOST), gateway, userId, or paymentOrderId.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Paginated list of payment disputes.',
    type: PaginatedPaymentDisputesResponseDto,
  })
  @SerializeExpose(PaginatedPaymentDisputesResponseDto)
  async listDisputes(
    @Query() query: ListPaymentDisputesQueryDto,
  ): Promise<PaginatedPaymentDisputesResponseDto> {
    return this.paymentsService.listDisputes(query);
  }

  /**
   * Manually resolves an OPEN payment dispute (step-up TOTP required).
   */
  @Post('disputes/:disputeId/resolve')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Manually resolve an open payment dispute',
    description:
      'Transitions an OPEN dispute to WON or LOST with ADMIN attribution in PaymentOrderEvent and AuditLog. Requires step-up TOTP.',
  })
  @ApiParam({
    name: 'disputeId',
    description: 'Internal ULID of the PaymentDispute.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Dispute resolved successfully.',
    type: ResolvePaymentDisputeResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Pre-dispute inquiries cannot be resolved as WON or LOST.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Payment dispute not found.',
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'Payment dispute is already in a terminal status.',
  })
  @SerializeExpose(ResolvePaymentDisputeResponseDto)
  async resolveDispute(
    @Param('disputeId', ParseUlidPipe) disputeId: string,
    @Body() dto: ResolvePaymentDisputeRequestDto,
  ): Promise<ResolvePaymentDisputeResponseDto> {
    const adminActorId =
      this.cls.get<string | undefined>('adminEmailHash') ??
      this.cls.get<string | undefined>('adminSub') ??
      'admin';

    return this.paymentsService.resolveDisputeByAdmin({
      disputeId,
      outcome: dto.outcome,
      reason: dto.reason,
      gatewayNote: dto.gatewayNote,
      restoreAccountHold: dto.restoreAccountHold,
      adminActorId,
    });
  }

  /**
   * Lifts a dispute-related SUSPENDED account hold cleanly (step-up TOTP required).
   */
  @Post('disputes/:disputeId/lift-hold')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Lift a dispute account hold',
    description:
      'Restores a SUSPENDED user linked to the dispute to ACTIVE with mandatory audit reason and ADMIN_HOLD_LIFTED timeline entry. Requires step-up TOTP.',
  })
  @ApiParam({
    name: 'disputeId',
    description: 'Internal ULID of the PaymentDispute.',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Dispute hold processed.',
    type: LiftDisputeHoldResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Payment dispute not found.',
  })
  @SerializeExpose(LiftDisputeHoldResponseDto)
  async liftDisputeHold(
    @Param('disputeId', ParseUlidPipe) disputeId: string,
    @Body() dto: LiftDisputeHoldRequestDto,
  ): Promise<LiftDisputeHoldResponseDto> {
    const adminActorId =
      this.cls.get<string | undefined>('adminEmailHash') ??
      this.cls.get<string | undefined>('adminSub') ??
      'admin';

    return this.paymentsService.liftDisputeHoldByAdmin({
      disputeId,
      reason: dto.reason,
      adminActorId,
    });
  }
}
