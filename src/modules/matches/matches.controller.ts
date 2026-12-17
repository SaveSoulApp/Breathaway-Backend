import {
  Controller,
  Delete,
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
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApiStandardErrors, CurrentUserId } from '@common/decorators';
import { JwtAuthGuard } from '@common/guards';
import { DecryptResponse, SerializeExpose } from '@common/interceptors';
import { BaseController } from '@core/base';
import { CRYPTO_AAD } from '@core/crypto/crypto.constants';
import { LoggerService } from '@core/logger';

import {
  MatchAcknowledgeResponseDto,
  MatchListQueryRequestDto,
  MatchResponseDto,
  PaginatedMatchResponseDto,
} from './dto';
import { MatchesService } from './matches.service';

@ApiTags('Matches')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@DecryptResponse({
  'me.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  'me.lastName': CRYPTO_AAD.USER_PROFILE_LAST_NAME,
  'otherUser.firstName': CRYPTO_AAD.USER_PROFILE_FIRST_NAME,
  'otherUser.lastName': CRYPTO_AAD.USER_PROFILE_LAST_NAME,
  'otherUser.label': CRYPTO_AAD.LIKE_LABEL,
})
@ApiStandardErrors()
@Controller({
  path: 'matches',
  version: ['1'],
})
/**
 * Handles HTTP operations for the /matches resource.
 *
 * All endpoints are JWT-protected. Responses are normalised from the
 * authenticated user's perspective — "me" vs "otherUser" fields are
 * resolved at the service layer based on the caller's user ID.
 */
export class MatchesController extends BaseController {
  constructor(
    logger: LoggerService,
    private readonly matchesService: MatchesService,
  ) {
    super(logger);
  }

  /**
   * Returns a paginated list of all ACTIVE matches for the authenticated user.
   *
   * Only matches where neither participant has been soft-deleted are returned.
   * Results are ordered by most-recently-matched first.
   *
   * @param query - Pagination parameters (`page`, `limit`; defaults: 1, 20).
   * @returns A paginated response containing match summaries with both users'
   *   basic profile info and the like label (falling back to the matched identity).
   */
  @Get()
  @ApiOperation({ summary: 'Get authenticated user active matches' })
  @ApiResponse({ status: HttpStatus.OK, type: PaginatedMatchResponseDto })
  @SerializeExpose(PaginatedMatchResponseDto)
  async findAll(
    @CurrentUserId() userId: string,
    @Query() query: MatchListQueryRequestDto,
  ) {
    return this.matchesService.findAllForUser(userId, query);
  }

  /**
   * Retrieves a single match by its ID, verifying the authenticated user is a
   * participant before returning the record.
   *
   * @param id - UUID of the match to retrieve.
   * @returns The match detail DTO normalised to the caller's perspective.
   * @throws {NotFoundException} When no active match exists with the given ID
   *   for the authenticated user.
   */
  @Get(':id')
  @ApiOperation({ summary: 'Get a specific match by ID' })
  @ApiResponse({ status: HttpStatus.OK, type: MatchResponseDto })
  @SerializeExpose(MatchResponseDto)
  async findOne(@CurrentUserId() userId: string, @Param('id') id: string) {
    return this.matchesService.findOneForUser(id, userId);
  }

  /**
   * Marks an active match as acknowledged for the authenticated user so the
   * client can skip showing the one-time match acknowledgment screen on
   * subsequent visits.
   *
   * @param id - ID of the match to acknowledge.
   * @returns Minimal acknowledgment state (`id`, `isAcknowledged`, `acknowledgedAt`).
   * @throws {NotFoundException} When no active match exists with the given ID
   *   for the authenticated user.
   */
  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Acknowledge a match for the authenticated user' })
  @ApiResponse({
    status: HttpStatus.OK,
    type: MatchAcknowledgeResponseDto,
  })
  @SerializeExpose(MatchAcknowledgeResponseDto)
  async acknowledge(@CurrentUserId() userId: string, @Param('id') id: string) {
    return this.matchesService.acknowledgeMatch(id, userId);
  }

  /**
   * Unmatches the authenticated user from the specified match, soft-deleting
   * the record and setting its status to UNMATCHED.
   *
   * @param id - UUID of the match to dissolve.
   * @throws {NotFoundException} When no active match exists with the given ID
   *   for the authenticated user.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unmatch from a user (Soft delete match)' })
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'Match removed successfully',
  })
  async remove(
    @CurrentUserId() userId: string,
    @Param('id') id: string,
  ): Promise<void> {
    await this.matchesService.unmatch(id, userId);
  }
}
