import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Validate,
  ValidateIf,
  type ValidationArguments,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';

import { NotificationCategory } from '../../enums/notification-category.enum';
import { NotificationChannel } from '../../enums/notification-channel.enum';
import { NotificationPriority } from '../../enums/notification-priority.enum';
import { NotificationType } from '../../enums/notification-type.enum';

@ValidatorConstraint({ name: 'HasNotificationTarget', async: false })
class HasNotificationTargetConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const dto = args.object as SendNotificationRequestDto;
    return dto.userIds !== undefined || dto.phoneNumbers !== undefined;
  }

  defaultMessage(): string {
    return 'Either userIds or phoneNumbers must be provided';
  }
}

export class SendNotificationRequestDto {
  @ApiPropertyOptional({
    description: 'Channels to send the notification through',
    enum: NotificationChannel,
    isArray: true,
    default: [NotificationChannel.PUSH],
  })
  @IsArray()
  @IsEnum(NotificationChannel, { each: true })
  @IsOptional()
  channels?: NotificationChannel[] = [NotificationChannel.PUSH];

  @ApiPropertyOptional({
    description:
      'List of user IDs to send the notification to (required unless phoneNumbers is provided)',
    type: [String],
    example: ['01J8VXYZ000000000000000001'],
  })
  @ValidateIf((o: SendNotificationRequestDto) => o.userIds !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  userIds?: string[];

  @ApiPropertyOptional({
    description:
      'List of target user phone numbers (E.164 format such as +919876543210, or local numbers paired with countryCode)',
    type: [String],
    example: ['+919876543210'],
  })
  @ValidateIf((o: SendNotificationRequestDto) => o.phoneNumbers !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  phoneNumbers?: string[];

  @ApiPropertyOptional({
    description:
      'Default country dialing code (e.g. +91) prepended to phoneNumbers that omit a leading + prefix',
    example: '+91',
  })
  @IsString()
  @IsOptional()
  @Matches(/^\+?\d{1,4}$/, {
    message: 'countryCode must be a valid dialing prefix such as +91 or 91',
  })
  countryCode?: string;

  @ApiPropertyOptional({
    description:
      'Title of the notification (optional if using standard template)',
    example: 'New Message',
  })
  @IsString()
  @IsOptional()
  title?: string;

  @ApiPropertyOptional({
    description:
      'Body/content of the notification (optional if using standard template)',
    example: 'You have a new message from John',
  })
  @IsString()
  @IsOptional()
  body?: string;

  @ApiProperty({
    description: 'Type of the notification',
    enum: NotificationType,
  })
  @Validate(HasNotificationTargetConstraint)
  @IsEnum(NotificationType)
  type: NotificationType;

  @ApiProperty({
    description: 'Category of the notification',
    enum: NotificationCategory,
  })
  @IsEnum(NotificationCategory)
  category: NotificationCategory;

  @ApiPropertyOptional({
    description: 'Priority of the notification',
    enum: NotificationPriority,
    default: NotificationPriority.NORMAL,
  })
  @IsEnum(NotificationPriority)
  @IsOptional()
  priority?: NotificationPriority = NotificationPriority.NORMAL;

  @ApiPropertyOptional({
    description: 'Unique identifier for the notification',
  })
  @IsString()
  @IsOptional()
  id?: string;

  @ApiPropertyOptional({
    description: 'Additional payload data',
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  @IsOptional()
  payload?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Per-recipient template data overrides keyed by userId (for batch personalization)',
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  @IsOptional()
  recipientData?: Record<string, Record<string, unknown>>;

  @ApiPropertyOptional({
    description: 'Badge count to display on the app icon',
    type: Number,
  })
  @IsInt()
  @IsOptional()
  @Type(() => Number)
  badge?: number;

  @ApiPropertyOptional({
    description: 'Sound to play when notification is received',
    default: 'default',
  })
  @IsString()
  @IsOptional()
  sound?: string = 'default';

  @ApiPropertyOptional({
    description: 'Deep link route or URL for client navigation',
    example: '/matches/match-123',
  })
  @IsString()
  @IsOptional()
  link?: string;
}
