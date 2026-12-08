import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IdentityType, IntentType, LikeStatus } from '@prisma/client';
import { Expose, Type } from 'class-transformer';

import { BaseAuditExcludeDto, PaginationMeta } from '@common/dto';

/**
 * Minimal target identity shape embedded in every like response.
 *
 * `publicValue` is decrypted by the service before serialisation — callers always
 * receive the plaintext value (e.g. the full phone number or handle).
 */
export class LikeTargetIdentityDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty({ enum: IdentityType })
  @Expose()
  type: IdentityType;

  @ApiProperty()
  @Expose()
  publicValue: string;
}

/**
 * Response shape for a single like — returned by POST, GET /:id, and PATCH /:id/label.
 */
export class LikeResponseDto extends BaseAuditExcludeDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty({ enum: IntentType })
  @Expose()
  intent: IntentType;

  @ApiProperty({ enum: LikeStatus })
  @Expose()
  status: LikeStatus;

  @ApiPropertyOptional({
    description:
      "A personal label to remember who this like is for (e.g. 'Sarah', 'My Crush')",
  })
  @Expose()
  label: string | null;

  @ApiProperty({ type: LikeTargetIdentityDto })
  @Expose()
  @Type(() => LikeTargetIdentityDto)
  targetIdentity: LikeTargetIdentityDto;

  @ApiPropertyOptional({
    description:
      'The ID of the match formed by this like, if status is MATCHED; null otherwise.',
    example: '01M5F3E5DA9G9DMEM93V3K1T5F',
  })
  @Expose()
  matchId: string | null;

  @ApiPropertyOptional()
  @Expose()
  expiresAt: Date | null;

  @ApiPropertyOptional({
    description:
      'Whether the sender opted to notify the recipient anonymously on creation.',
    example: true,
  })
  @Expose()
  notifyRecipientAnonymously?: boolean;

  @ApiPropertyOptional({
    description:
      'Server-generated masked hint of the sender identity if the sender opted to reveal partial characters.',
    example: '+91 •8•••4••1•',
    nullable: true,
  })
  @Expose()
  senderMaskedHint?: string | null;
}

/**
 * Paginated wrapper returned by GET /likes.
 *
 * `meta` carries cursor information (page, limit, total, hasNext, hasPrev) to
 * support client-side infinite-scroll or page-based navigation.
 */
export class PaginatedLikeResponseDto {
  @ApiProperty({ type: [LikeResponseDto] })
  @Expose()
  @Type(() => LikeResponseDto)
  data: LikeResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
