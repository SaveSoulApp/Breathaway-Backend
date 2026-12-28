import { ApiProperty } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { PaginationMeta } from '@common/dto';

import { AdminUserListItemResponseDto } from './admin-user-list-item.response.dto';

/**
 * Paginated response envelope for `GET /admin/users`.
 */
export class PaginatedAdminUsersResponseDto {
  @ApiProperty({ type: [AdminUserListItemResponseDto] })
  @Expose()
  @Type(() => AdminUserListItemResponseDto)
  data: AdminUserListItemResponseDto[];

  @ApiProperty({ type: PaginationMeta })
  @Expose()
  @Type(() => PaginationMeta)
  meta: PaginationMeta;
}
