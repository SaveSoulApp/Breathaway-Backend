import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

import { AllowNonWhitelisted } from '@common/decorators';

/**
 * Order details in Cashfree webhook payload.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookOrderDto {
  @ApiPropertyOptional({
    description:
      'Our internal order identifier (receipt) passed during creation.',
  })
  @IsString()
  @IsOptional()
  order_id?: string;

  @ApiPropertyOptional({
    description: 'Order amount in decimal currency unit.',
  })
  @IsNumber()
  @IsOptional()
  order_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  order_currency?: string;
}

/**
 * Payment details in Cashfree webhook payload.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookPaymentDto {
  @ApiPropertyOptional({ description: 'Cashfree gateway payment identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  cf_payment_id?: string;

  @ApiPropertyOptional({
    description: 'Payment status, e.g. "SUCCESS", "FAILED", "USER_DROPPED".',
  })
  @IsString()
  @IsOptional()
  payment_status?: string;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  payment_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  payment_currency?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  payment_message?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  payment_time?: string;
}

/**
 * Refund details in Cashfree `REFUND_STATUS_WEBHOOK` payload.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookRefundDto {
  @ApiPropertyOptional({ description: 'Cashfree gateway refund identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  cf_refund_id?: string;

  @ApiPropertyOptional({ description: 'Merchant refund identifier.' })
  @IsString()
  @IsOptional()
  refund_id?: string;

  @ApiPropertyOptional({ description: 'Cashfree gateway payment identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  cf_payment_id?: string;

  @ApiPropertyOptional({ description: 'Cashfree order identifier.' })
  @IsString()
  @IsOptional()
  order_id?: string;

  @ApiPropertyOptional({
    description: 'Refund amount in decimal currency unit.',
  })
  @IsNumber()
  @IsOptional()
  refund_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  refund_currency?: string;

  @ApiPropertyOptional({
    description: 'Refund status, e.g. "SUCCESS", "PENDING", "CANCELLED".',
  })
  @IsString()
  @IsOptional()
  refund_status?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  refund_note?: string;

  @ApiPropertyOptional({
    description: 'Cashfree refund type ("MERCHANT_INITIATED" or "AUTOMATIC").',
  })
  @IsString()
  @IsOptional()
  refund_type?: string;

  @ApiPropertyOptional({ description: 'Acquirer reference number (ARN/UTR).' })
  @IsString()
  @IsOptional()
  refund_arn?: string;

  @ApiPropertyOptional({ description: 'Refund settlement mode.' })
  @IsString()
  @IsOptional()
  refund_mode?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  created_at?: string;
}

/**
 * Order/payment details block sent in Cashfree `DISPUTE_CREATED`, `DISPUTE_UPDATED`,
 * and `DISPUTE_CLOSED` webhook payloads.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookOrderDetailsDto {
  @ApiPropertyOptional({ description: 'Cashfree order identifier.' })
  @IsString()
  @IsOptional()
  order_id?: string;

  @ApiPropertyOptional({ description: 'Order amount in decimal major unit.' })
  @IsNumber()
  @IsOptional()
  order_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  order_currency?: string;

  @ApiPropertyOptional({ description: 'Cashfree gateway payment identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  cf_payment_id?: string;

  @ApiPropertyOptional({ description: 'Payment amount in decimal major unit.' })
  @IsNumber()
  @IsOptional()
  payment_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  payment_currency?: string;

  @ApiPropertyOptional({
    description: 'Payment method group (e.g. upi, card).',
  })
  @IsString()
  @IsOptional()
  payment_group?: string;
}

/**
 * Dispute / chargeback details in Cashfree `DISPUTE_STATUS_WEBHOOK` payload.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookDisputeDto {
  @ApiPropertyOptional({ description: 'Cashfree dispute identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  dispute_id?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  dispute_type?: string;

  @ApiPropertyOptional({
    description:
      'Cashfree dispute status, e.g. "DISPUTE_CREATED", "DISPUTE_WON", "DISPUTE_LOST".',
  })
  @IsString()
  @IsOptional()
  dispute_status?: string;

  @ApiPropertyOptional({ description: 'Cashfree gateway payment identifier.' })
  @Transform(({ value }: { value: unknown }): string | undefined =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined,
  )
  @IsString()
  @IsOptional()
  cf_payment_id?: string;

  @ApiPropertyOptional({ description: 'Cashfree order identifier.' })
  @IsString()
  @IsOptional()
  order_id?: string;

  @ApiPropertyOptional({
    description: 'Dispute amount in decimal currency unit.',
  })
  @IsNumber()
  @IsOptional()
  dispute_amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  dispute_amount_currency?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  reason_description?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  reason_code?: string;

  @ApiPropertyOptional({
    description: 'Evidence submission deadline timestamp.',
  })
  @IsString()
  @IsOptional()
  respond_by?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  dispute_action_on?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  cf_dispute_remarks?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  created_at?: string;
}

/**
 * Data payload in Cashfree webhook event.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookDataDto {
  @ApiPropertyOptional({ type: () => CashfreeWebhookOrderDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashfreeWebhookOrderDto)
  order?: CashfreeWebhookOrderDto;

  @ApiPropertyOptional({ type: () => CashfreeWebhookOrderDetailsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashfreeWebhookOrderDetailsDto)
  order_details?: CashfreeWebhookOrderDetailsDto;

  @ApiPropertyOptional({ type: () => CashfreeWebhookPaymentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashfreeWebhookPaymentDto)
  payment?: CashfreeWebhookPaymentDto;

  @ApiPropertyOptional({ type: () => CashfreeWebhookRefundDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashfreeWebhookRefundDto)
  refund?: CashfreeWebhookRefundDto;

  @ApiPropertyOptional({ type: () => CashfreeWebhookDisputeDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashfreeWebhookDisputeDto)
  dispute?: CashfreeWebhookDisputeDto;
}

/**
 * Top-level Cashfree webhook request body.
 *
 * Annotated with `@AllowNonWhitelisted()` because Cashfree payload evolves —
 * new fields must not cause 400 rejection.
 */
@AllowNonWhitelisted()
export class CashfreeWebhookRequestDto {
  @ApiPropertyOptional({ type: () => CashfreeWebhookDataDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CashfreeWebhookDataDto)
  data?: CashfreeWebhookDataDto;

  @ApiPropertyOptional({
    description:
      'Event type in Cashfree PG v2, e.g. "PAYMENT_SUCCESS_WEBHOOK", "ORDER_PAID".',
  })
  @IsString()
  @IsOptional()
  type?: string;

  @ApiPropertyOptional({
    description:
      'Event type alias sent by some Cashfree products or older versions.',
  })
  @IsString()
  @IsOptional()
  event_type?: string;

  @ApiPropertyOptional({ description: 'Timestamp of the event.' })
  @IsString()
  @IsOptional()
  event_time?: string;
}
