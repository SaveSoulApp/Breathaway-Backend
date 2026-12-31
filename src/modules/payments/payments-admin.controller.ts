import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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

import { ApiStandardErrors, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { ParseUlidPipe } from '@common/pipes/ulid-validation.pipe';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import {
  ListPaymentDisputesQueryDto,
  PaginatedPaymentDisputesResponseDto,
  PaymentOrderTimelineResponseDto,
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
}
