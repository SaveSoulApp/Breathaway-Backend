import { ApiProperty } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { PaginationMeta } from '@common/dto';

import { UserReportResponseDto } from './user-report.response.dto';

/**
 * Paginated response envelope for `GET /user-reports`.
 */
export class PaginatedUserReportsResponseDto {
  @ApiProperty({ type: [UserReportResponseDto] })
  @Expose()
  @Type(() => UserReportResponseDto)
  data: UserReportResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
