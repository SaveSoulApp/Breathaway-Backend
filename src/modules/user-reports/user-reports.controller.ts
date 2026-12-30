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
import { Throttle } from '@nestjs/throttler';

import {
  ApiPaginatedResponse,
  ApiStandardErrors,
  CurrentUserId,
} from '@common/decorators';
import { JwtAuthGuard } from '@common/guards';
import { SerializeExpose } from '@common/interceptors';
import { ParseUlidPipe } from '@common/pipes';
import { BaseController } from '@core/base';
import { LoggerService } from '@core/logger';

import {
  CreateUserReportRequestDto,
  PaginatedUserReportsResponseDto,
  UserReportListQueryRequestDto,
  UserReportResponseDto,
} from './dto';
import { UserReportsService } from './user-reports.service';

/**
 * User-facing HTTP resource for `/api/v1/user-reports`, allowing authenticated
 * users to report abusive accounts and view reports they have submitted.
 */
@ApiTags('User Reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ApiStandardErrors()
@Controller({
  path: 'user-reports',
  version: ['1'],
})
export class UserReportsController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly userReportsService: UserReportsService,
  ) {
    super(logger);
  }

  /**
   * Submits an abuse report against another user.
   */
  @Post()
  @Throttle({ short: { limit: 3, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Report a user',
    description:
      'Submits an abuse report against another user with optional chat room/message evidence. Prevents self-reporting and duplicate open reports.',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'User report submitted successfully.',
    type: UserReportResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Self-reporting or invalid chat room/message context.',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Target user not found.',
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'An active report already exists for this user.',
  })
  @SerializeExpose(UserReportResponseDto)
  async create(
    @CurrentUserId() userId: string,
    @Body() dto: CreateUserReportRequestDto,
  ): Promise<UserReportResponseDto> {
    return this.userReportsService.create(userId, dto);
  }

  /**
   * Lists paginated reports submitted by the authenticated user.
   */
  @Get()
  @ApiOperation({
    summary: 'List submitted user reports',
    description:
      'Returns paginated abuse reports submitted by the authenticated user.',
  })
  @ApiPaginatedResponse(
    UserReportResponseDto,
    'Paginated list of reports submitted by the user',
  )
  @SerializeExpose(PaginatedUserReportsResponseDto)
  async findAll(
    @CurrentUserId() userId: string,
    @Query() query: UserReportListQueryRequestDto,
  ): Promise<PaginatedUserReportsResponseDto> {
    return this.userReportsService.findAllForUser(userId, query);
  }

  /**
   * Retrieves a single report submitted by the authenticated user.
   */
  @Get(':id')
  @ApiOperation({ summary: 'Get a specific submitted report by ID' })
  @ApiParam({ name: 'id', description: 'ULID of the user report' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: UserReportResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User report not found.',
  })
  @SerializeExpose(UserReportResponseDto)
  async findOne(
    @CurrentUserId() userId: string,
    @Param('id', ParseUlidPipe) id: string,
  ): Promise<UserReportResponseDto> {
    return this.userReportsService.findOneForUser(id, userId);
  }
}
