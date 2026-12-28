import { ApiProperty } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class TotpBackupCodesResponseDto {
  @ApiProperty({
    description:
      'One-time recovery backup codes. Store securely; they cannot be viewed again.',
    type: [String],
  })
  @Expose()
  backupCodes: string[];

  @ApiProperty({
    description: 'Timestamp when TOTP enrollment or code rotation occurred',
  })
  @Expose()
  generatedAt: Date;
}
