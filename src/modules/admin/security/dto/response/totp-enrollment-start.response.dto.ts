import { ApiProperty } from '@nestjs/swagger';
import { Expose } from 'class-transformer';

export class TotpEnrollmentStartResponseDto {
  @ApiProperty({
    description:
      'Standard otpauth:// URI suitable for rendering as a QR code in authenticator apps.',
  })
  @Expose()
  otpauthUri: string;

  @ApiProperty({
    description:
      'Base32 secret key for manual entry into an authenticator app (shown once during setup).',
  })
  @Expose()
  manualSecret: string;

  @ApiProperty({
    description: 'Issuer label displayed in the authenticator app',
  })
  @Expose()
  issuer: string;

  @ApiProperty({
    description: 'Account label displayed in the authenticator app',
  })
  @Expose()
  accountName: string;

  @ApiProperty({
    description: 'Timestamp when this pending enrollment setup expires',
  })
  @Expose()
  expiresAt: Date;
}
