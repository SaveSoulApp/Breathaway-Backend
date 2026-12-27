import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

/**
 * Decrypted personal profile details included inside `profile.json`.
 */
export class DsarProfileDetailsExportDto {
  @ApiProperty({
    description: 'Decrypted first name of the user',
    example: 'Alice',
  })
  @Expose()
  firstName: string;

  @ApiPropertyOptional({
    description: 'Decrypted last name of the user, if provided',
    example: 'Smith',
    nullable: true,
  })
  @Expose()
  lastName: string | null;

  @ApiPropertyOptional({
    description: 'Date of birth in ISO 8601 format, if provided',
    example: '1995-05-15T00:00:00.000Z',
    nullable: true,
  })
  @Expose()
  dateOfBirth: string | null;

  @ApiPropertyOptional({
    description: 'Human-readable gender label',
    example: 'Female',
    nullable: true,
  })
  @Expose()
  gender: string | null;

  @ApiProperty({
    description: 'Timestamp when the profile was created',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  createdAt: string;

  @ApiProperty({
    description: 'Timestamp when the profile was last updated',
    example: '2026-01-02T00:00:00.000Z',
  })
  @Expose()
  updatedAt: string;
}

/**
 * Export payload for `profile.json`, excluding internal user and profile IDs.
 */
export class DsarProfileExportDto {
  @ApiPropertyOptional({
    description: 'ISO 3166-1 alpha-2 country code associated with the account',
    example: 'IN',
    nullable: true,
  })
  @Expose()
  countryCode: string | null;

  @ApiProperty({
    description: 'Timestamp when the account was registered',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  accountCreatedAt: string;

  @ApiPropertyOptional({
    description: 'Personal profile attributes, or null if not yet completed',
    type: DsarProfileDetailsExportDto,
    nullable: true,
  })
  @Expose()
  @Type(() => DsarProfileDetailsExportDto)
  profile: DsarProfileDetailsExportDto | null;
}

/**
 * Decrypted linked identity record included inside `identities.json`.
 */
export class DsarIdentityItemExportDto {
  @ApiProperty({
    description: 'Human-readable identity channel name',
    example: 'Phone number',
  })
  @Expose()
  channel: string;

  @ApiPropertyOptional({
    description: 'Decrypted public identifier (phone, email, or handle)',
    example: '+919876543210',
    nullable: true,
  })
  @Expose()
  identifier: string | null;

  @ApiPropertyOptional({
    description: 'Decrypted external social platform account ID, if linked',
    example: null,
    nullable: true,
  })
  @Expose()
  externalAccountId: string | null;

  @ApiProperty({
    description: 'Whether ownership of this identity has been verified',
    example: true,
  })
  @Expose()
  verified: boolean;

  @ApiPropertyOptional({
    description: 'Timestamp when the identity was verified',
    example: '2026-01-01T00:05:00.000Z',
    nullable: true,
  })
  @Expose()
  verifiedAt: string | null;

  @ApiProperty({
    description: 'Timestamp when the identity was linked to the account',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  linkedAt: string;
}

/**
 * Authentication credential summary included inside `identities.json`.
 */
export class DsarLoginMethodExportDto {
  @ApiProperty({
    description: 'Human-readable login method',
    example: 'Phone number',
  })
  @Expose()
  method: string;

  @ApiPropertyOptional({
    description: 'Masked representation of the login credential',
    example: '+91••••9999',
    nullable: true,
  })
  @Expose()
  maskedValue: string | null;

  @ApiProperty({
    description: 'Whether this is the primary login credential',
    example: true,
  })
  @Expose()
  primaryLoginMethod: boolean;

  @ApiProperty({
    description: 'Timestamp when the login credential was added',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  createdAt: string;
}

/**
 * Export payload for `identities.json`.
 */
export class DsarIdentitiesExportDto {
  @ApiProperty({
    description: 'Decrypted identities linked to the account',
    type: [DsarIdentityItemExportDto],
  })
  @Expose()
  @Type(() => DsarIdentityItemExportDto)
  identities: DsarIdentityItemExportDto[];

  @ApiProperty({
    description: 'Configured login credentials for the account',
    type: [DsarLoginMethodExportDto],
  })
  @Expose()
  @Type(() => DsarLoginMethodExportDto)
  loginMethods: DsarLoginMethodExportDto[];
}

/**
 * Export payload item for `devices.json`.
 */
export class DsarDeviceExportDto {
  @ApiProperty({
    description: 'Human-readable device platform',
    example: 'iOS',
  })
  @Expose()
  platform: string;

  @ApiPropertyOptional({
    description: 'Client-reported device identifier, if available',
    example: 'A1B2C3D4-E5F6',
    nullable: true,
  })
  @Expose()
  deviceIdentifier: string | null;

  @ApiPropertyOptional({
    description: 'Installed application version at registration',
    example: '1.2.0',
    nullable: true,
  })
  @Expose()
  appVersion: string | null;

  @ApiProperty({
    description: 'Whether the device registration is currently active',
    example: true,
  })
  @Expose()
  active: boolean;

  @ApiProperty({
    description: 'Timestamp when the device was registered',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  registeredAt: string;
}
