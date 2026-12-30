import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserReportReason, UserReportStatus } from '@prisma/client';
import { Expose } from 'class-transformer';

/**
 * User-safe representation of a `UserReport` returned on `/user-reports` endpoints.
 * Deliberately excludes internal admin reviewer identifiers and moderation notes.
 */
export class UserReportResponseDto {
  @ApiProperty({
    description: 'Unique identifier (ULID) of the report',
  })
  @Expose()
  id: string;

  @ApiProperty({
    description: 'ULID of the reported user',
  })
  @Expose()
  reportedUserId: string;

  @ApiProperty({
    enum: UserReportReason,
    enumName: 'UserReportReason',
  })
  @Expose()
  reason: UserReportReason;

  @ApiPropertyOptional({
    description: 'Incident description supplied by the reporter',
    nullable: true,
  })
  @Expose()
  description: string | null;

  @ApiPropertyOptional({
    description: 'Referenced chat room UUID, if supplied',
    nullable: true,
  })
  @Expose()
  roomId: string | null;

  @ApiPropertyOptional({
    description: 'Referenced message UUID, if supplied',
    nullable: true,
  })
  @Expose()
  messageId: string | null;

  @ApiProperty({
    enum: UserReportStatus,
    enumName: 'UserReportStatus',
  })
  @Expose()
  status: UserReportStatus;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiProperty()
  @Expose()
  updatedAt: Date;
}
