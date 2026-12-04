import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IdentityType, IntentType } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * Inline identity payload used when the caller does not yet have an identity ID.
 *
 * The service will normalise `publicValue` and `platformId` to lowercase before hashing.
 * If an identity already exists with the same type + hash, the like is linked to that
 * existing record rather than creating a duplicate.
 */
export class TargetIdentityInputDto {
  /** Determines which normalisation and hashing strategy is applied to `publicValue`. */
  @ApiProperty({
    enum: IdentityType,
    description: 'Type of identity to resolve or create',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsEnum(IdentityType)
  @IsNotEmpty()
  type: IdentityType;

  /** Raw human-readable value (e.g. phone number, Instagram handle); lowercased before hashing. */
  @ApiProperty({
    description: 'The raw public value (e.g. phone number, IG handle)',
  })
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  publicValue: string;

  /**
   * Platform-specific numeric ID (e.g. Instagram user ID) used as a secondary key.
   * Stored as a hash; lowercased before hashing.
   */
  @ApiPropertyOptional({ description: 'Constant numeric platform ID' })
  @IsString()
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  platformId?: string;
}

/**
 * Optional masked identity hint configuration supplied by the sender when
 * `notifyRecipientAnonymously` is true.
 *
 * The client specifies one of the sender's own verified PHONE or INSTAGRAM
 * identities and up to 3 character/digit positions to expose. The server
 * validates ownership and constructs the masked string.
 */
export class MaskedIdentityHintDto {
  @ApiPropertyOptional({
    description:
      'Verified PHONE or INSTAGRAM Identity ID owned by the sender to generate the hint from. If omitted/empty, no hint is sent.',
    example: '01M5F3E5DA9G9DMEM93V3K1T5F',
  })
  @IsOptional()
  @IsString()
  identityId?: string;

  @ApiPropertyOptional({
    description:
      '0-based character/digit positions in the canonical identity value to reveal (up to 3 unique indices). If omitted/empty, no hint is sent.',
    type: [Number],
    example: [1, 5, 8],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsInt({ each: true })
  @Min(0, { each: true })
  revealedIndices?: number[];
}

/**
 * Payload for POST /likes — records a user's intent to connect with another person.
 *
 * Exactly one of `targetIdentityId` or `targetIdentity` must be provided; the service
 * will throw if both are absent.
 */
export class CreateLikeRequestDto {
  /**
   * Preferred when the identity ID is already known (e.g. from a prior search result).
   * Mutually exclusive with `targetIdentity`; if both are supplied, this takes precedence.
   */
  @ApiPropertyOptional({
    description: 'Existing Identity ID, if already known',
  })
  @IsOptional()
  @IsString()
  targetIdentityId?: string;

  @ApiPropertyOptional({
    type: TargetIdentityInputDto,
    description:
      'Raw identity input to resolve or create if targetIdentityId is not provided',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TargetIdentityInputDto)
  targetIdentity?: TargetIdentityInputDto;

  @ApiProperty({ enum: IntentType })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsEnum(IntentType)
  @IsNotEmpty()
  intent: IntentType;

  @ApiPropertyOptional({
    description:
      "A personal label to remember who this like is for (e.g. 'Sarah', 'My Crush')",
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  label?: string;

  /**
   * Optional duration in whole days after which this like will expire.
   *
   * When provided and greater than zero, the service calculates `expiresAt` as
   * `now + expiryDays` (end-of-day in the caller's timezone if supplied).
   * When absent, `null`, or `0`, the like is permanent (`expiresAt = null`).
   */
  @ApiPropertyOptional({
    description:
      'Number of days until the like expires. Omit or set to null for a permanent like (no expiry).',
    minimum: 1,
    example: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  expiryDays?: number | null;

  /**
   * Whether to anonymously notify the recipient that someone liked them on BreathAway (via WhatsApp).
   * Defaults to true. If explicitly set to false, recipient WhatsApp notifications are suppressed.
   */
  @ApiPropertyOptional({
    description:
      'Whether to anonymously notify the recipient that someone liked them on BreathAway (via WhatsApp). Defaults to true.',
    default: true,
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  notifyRecipientAnonymously?: boolean = true;

  /**
   * Optional masked identity hint allowing the sender to expose up to 3 positions
   * of their own verified PHONE or INSTAGRAM identity in the anonymous WhatsApp alert.
   * Requires `notifyRecipientAnonymously` to be true.
   */
  @ApiPropertyOptional({
    type: MaskedIdentityHintDto,
    description:
      'Optional masked identity hint to include in the anonymous WhatsApp notification. Only valid when notifyRecipientAnonymously is true.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => MaskedIdentityHintDto)
  maskedIdentityHint?: MaskedIdentityHintDto;
}
