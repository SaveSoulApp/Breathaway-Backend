import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { RequireAdminTotp } from '@common/decorators/require-admin-totp.decorator';
import { SkipClientIdentity } from '@common/decorators/skip-client-identity.decorator';
import { SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';
import { AdminOidcAuthGuard } from '@modules/admin/guards/admin-oidc-auth.guard';

import {
  PaginatedTransactionResponseDto,
  TransactionQueryRequestDto,
  TransactionResponseDto,
} from './dto';
import { TransactionsService } from './transactions.service';

/**
 * Administrative read surface for the /transactions domain.
 *
 * Transactions are written exclusively by gateway webhook handlers, never by a
 * client, so this controller is read-only. The listing is not scoped to a user —
 * it spans every account — which is why it sits behind Google OIDC Bearer Auth
 * alongside the other admin controllers rather than the JWT guard.
 */
@ApiTags('Admin - Transactions')
@SkipClientIdentity()
@ApiBearerAuth('gcp-oidc')
@UseGuards(AdminOidcAuthGuard)
@Controller({
  path: 'admin/transactions',
  version: ['1'],
})
export class TransactionsController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly transactionsService: TransactionsService,
  ) {
    super(logger);
  }

  /**
   * Returns a paginated, filtered list of gateway transactions across all users.
   *
   * @param query - Pagination, sorting, and filter options.
   * @returns A paginated list of transactions.
   */
  @Get()
  @RequireAdminTotp('session')
  @ApiOperation({ summary: 'List gateway transactions' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: PaginatedTransactionResponseDto,
  })
  @SerializeExpose(PaginatedTransactionResponseDto)
  async findAll(
    @Query() query: TransactionQueryRequestDto,
  ): Promise<PaginatedTransactionResponseDto> {
    return this.transactionsService.findAll(query);
  }

  /**
   * Retrieves a single transaction by ID.
   *
   * @param id - ULID of the transaction.
   * @returns The matching transaction.
   */
  @Get(':id')
  @RequireAdminTotp('session')
  @ApiOperation({ summary: 'Get a single transaction' })
  @ApiResponse({ status: HttpStatus.OK, type: TransactionResponseDto })
  @SerializeExpose(TransactionResponseDto)
  async findOne(@Param('id') id: string): Promise<TransactionResponseDto> {
    return this.transactionsService.findOne(id);
  }
}
