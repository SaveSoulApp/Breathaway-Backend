import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class UpdateAdminStatusRequestDto {
  @ApiProperty({
    description: 'Whether the administrator account is active.',
    example: true,
  })
  @IsBoolean()
  isActive: boolean;
}
