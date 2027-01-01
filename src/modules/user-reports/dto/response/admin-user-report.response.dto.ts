import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserReportReason, UserReportStatus, UserStatus } from '@prisma/client';
import { Expose } from 'class-transformer';

/**
 * Administrative representation of a `UserReport`, including reporter/reported IDs,
 * target user's current moderation status, and review audit fields.
 */
export class AdminUserReportResponseDto {
  @ApiProperty()
  @Expose()
  id: string;

  @ApiProperty()
  @Expose()
  reporterUserId: string;

  @ApiProperty()
  @Expose()
  reportedUserId: string;

  @ApiPropertyOptional({
    enum: UserStatus,
    enumName: 'UserStatus',
    nullable: true,
  })
  @Expose()
  reportedUserStatus?: UserStatus | null;

  @ApiProperty({
    enum: UserReportReason,
    enumName: 'UserReportReason',
  })
  @Expose()
  reason: UserReportReason;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  description: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  roomId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  messageId: string | null;

  @ApiProperty({
    enum: UserReportStatus,
    enumName: 'UserReportStatus',
  })
  @Expose()
  status: UserReportStatus;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  reviewedByAdminId: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  reviewNotes: string | null;

  @ApiPropertyOptional({ nullable: true })
  @Expose()
  reviewedAt: Date | null;

  @ApiProperty()
  @Expose()
  createdAt: Date;

  @ApiProperty()
  @Expose()
  updatedAt: Date;
}
