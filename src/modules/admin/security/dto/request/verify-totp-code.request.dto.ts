import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, Length, Matches } from 'class-validator';

export class VerifyTotpCodeRequestDto {
  @ApiProperty({
    description:
      '6-digit authenticator TOTP code or 8-character recovery backup code (with or without hyphen).',
    example: '123456',
  })
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @Length(6, 24)
  @Matches(/^[A-Za-z0-9\s-]+$/, {
    message:
      'Code must contain only alphanumeric characters, spaces, or hyphens',
  })
  code: string;
}
