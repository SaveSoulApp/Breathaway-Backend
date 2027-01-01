import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { CurrentAdminEmail, RequireAdminTotp } from '@common/decorators';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';
import {
  CreatePlanPriceRequestDto,
  CreatePlanRequestDto,
  PaginatedSubscriptionPlanPriceHistoryResponseDto,
  QueryPriceHistoryRequestDto,
  SubscriptionPlanPriceResponseDto,
  SubscriptionPlanResponseDto,
  UpdatePlanPriceRequestDto,
  UpdatePlanRequestDto,
} from '@modules/subscriptions/dto';
import { SubscriptionPlansService } from '@modules/subscriptions/services/subscription-plans.service';

/**
 * Handles HTTP operations for the /admin/subscriptions resource.
 *
 * Exposes administrative endpoints to manage subscription plans, localized pricing,
 * promotional discount windows, and temporal price audit history.
 * Requires Google OIDC Bearer Auth with GCP IAM administrative authorization.
 */
@ApiTags('Admin - Subscriptions')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@Controller({
  path: 'admin/subscriptions',
  version: ['1'],
})
export class SubscriptionsAdminController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly subscriptionPlansService: SubscriptionPlansService,
  ) {
    super(logger);
  }

  /**
   * Creates a new subscription plan.
   *
   * @param dto - Details of the new plan (name, credits granted, validity days, etc).
   * @returns The newly created subscription plan.
   */
  @Post('plans')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new subscription plan' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    type: SubscriptionPlanResponseDto,
  })
  @SerializeExpose(SubscriptionPlanResponseDto)
  async createPlan(
    @Body() dto: CreatePlanRequestDto,
    @CurrentAdminEmail() adminEmail?: string,
  ) {
    return this.subscriptionPlansService.createPlan(dto, adminEmail);
  }

  /**
   * Retrieves all subscription plans in the system, both active and inactive.
   *
   * @returns An array of all subscription plans.
   */
  @Get('plans')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get list of all available subscription plans' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: [SubscriptionPlanResponseDto],
  })
  @SerializeExpose(SubscriptionPlanResponseDto)
  async listPlans() {
    return this.subscriptionPlansService.listAllPlans();
  }

  /**
   * Updates properties of an existing subscription plan.
   *
   * @param id - UUID of the subscription plan to update.
   * @param dto - Fields to update.
   * @returns The updated subscription plan.
   */
  @Patch('plans/:id')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update an existing subscription plan' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: SubscriptionPlanResponseDto,
  })
  @SerializeExpose(SubscriptionPlanResponseDto)
  async updatePlan(
    @Param('id') id: string,
    @Body() dto: UpdatePlanRequestDto,
    @CurrentAdminEmail() adminEmail?: string,
  ) {
    return this.subscriptionPlansService.updatePlan(id, dto, adminEmail);
  }

  /**
   * Adds a localized price entry to an existing subscription plan.
   *
   * @param planId - UUID of the subscription plan.
   * @param dto - Currency, country code, originalPrice, optional promotional discount, and audit reason.
   * @returns The newly created price entry.
   */
  @Post('plans/:planId/prices')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a price entry to a subscription plan' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    type: SubscriptionPlanPriceResponseDto,
  })
  @SerializeExpose(SubscriptionPlanPriceResponseDto)
  async addPlanPrice(
    @Param('planId') planId: string,
    @Body() dto: CreatePlanPriceRequestDto,
    @CurrentAdminEmail() adminEmail?: string,
  ) {
    return this.subscriptionPlansService.addPlanPrice(planId, dto, adminEmail);
  }

  /**
   * Updates an existing price entry, such as a base price increase/decrease or
   * scheduling/clearing a promotional discount window.
   *
   * @param planId - UUID of the subscription plan.
   * @param priceId - UUID of the price entry to modify.
   * @param dto - Price changes, promotional parameters, and audit reason.
   * @returns The updated price entry with resolved effective pricing.
   */
  @Patch('plans/:planId/prices/:priceId')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Update a price entry, base price hike, or promotional discount',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: SubscriptionPlanPriceResponseDto,
  })
  @SerializeExpose(SubscriptionPlanPriceResponseDto)
  async updatePlanPrice(
    @Param('planId') planId: string,
    @Param('priceId') priceId: string,
    @Body() dto: UpdatePlanPriceRequestDto,
    @CurrentAdminEmail() adminEmail?: string,
  ) {
    return this.subscriptionPlansService.updatePlanPrice(
      planId,
      priceId,
      dto,
      adminEmail,
    );
  }

  /**
   * Removes a localized price entry from a subscription plan and closes its active audit interval.
   *
   * @param planId - UUID of the subscription plan.
   * @param priceId - UUID of the price entry to remove.
   */
  @Delete('plans/:planId/prices/:priceId')
  @RequireAdminTotp('action')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a price entry from a subscription plan' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async removePlanPrice(
    @Param('planId') planId: string,
    @Param('priceId') priceId: string,
    @CurrentAdminEmail() adminEmail?: string,
  ): Promise<void> {
    await this.subscriptionPlansService.removePlanPrice(
      planId,
      priceId,
      adminEmail,
    );
  }

  /**
   * Queries the temporal price audit history for a plan across any date range or at a specific point in time.
   *
   * @param planId - UUID of the subscription plan.
   * @param query - Date range (startDate, endDate) or pointInTime filter.
   * @returns Chronological list of price configurations and audit records.
   */
  @Get('plans/:planId/prices/history')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Query price audit history across date ranges or at a point in time',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: PaginatedSubscriptionPlanPriceHistoryResponseDto,
  })
  @SerializeExpose(PaginatedSubscriptionPlanPriceHistoryResponseDto)
  async getPriceHistory(
    @Param('planId') planId: string,
    @Query() query: QueryPriceHistoryRequestDto,
  ) {
    return this.subscriptionPlansService.getPriceHistory(planId, query);
  }
}
