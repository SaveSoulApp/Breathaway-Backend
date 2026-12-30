import { ApiProperty } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { PaginationMeta } from '@common/dto';

import { AdminUserReportResponseDto } from './admin-user-report.response.dto';

/**
 * Paginated response envelope for `GET /admin/user-reports`.
 */
export class PaginatedAdminUserReportsResponseDto {
  @ApiProperty({ type: [AdminUserReportResponseDto] })
  @Expose()
  @Type(() => AdminUserReportResponseDto)
  data: AdminUserReportResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
