import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

import { AllowNonWhitelisted } from '@common/decorators';

/**
 * Razorpay payment entity nested in the webhook payload.
 */
export class RazorpayPaymentDto {
  @ApiProperty()
  @IsString()
  id: string;

  @ApiProperty()
  @IsString()
  entity: string;

  @ApiProperty()
  @IsNumber()
  amount: number;

  @ApiProperty()
  @IsString()
  currency: string;

  @ApiProperty()
  @IsString()
  status: string;

  @ApiProperty()
  @IsString()
  order_id: string;

  @ApiPropertyOptional({ description: 'Payment method (e.g. upi, card).' })
  @IsString()
  @IsOptional()
  method?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  contact?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  email?: string;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  created_at?: number;
}

/**
 * Razorpay order entity nested in the webhook payload.
 */
export class RazorpayOrderDto {
  @ApiProperty()
  @IsString()
  id: string;

  @ApiProperty()
  @IsString()
  entity: string;

  @ApiProperty()
  @IsString()
  receipt: string;

  @ApiProperty()
  @IsString()
  status: string;
}

/**
 * Wrapper for the payment entity in Razorpay webhook payload.
 */
export class RazorpayPaymentEntityWrapperDto {
  @ApiProperty({ type: () => RazorpayPaymentDto })
  @ValidateNested()
  @Type(() => RazorpayPaymentDto)
  entity: RazorpayPaymentDto;
}

/**
 * Wrapper for the order entity in Razorpay webhook payload.
 */
export class RazorpayOrderEntityWrapperDto {
  @ApiProperty({ type: () => RazorpayOrderDto })
  @ValidateNested()
  @Type(() => RazorpayOrderDto)
  entity: RazorpayOrderDto;
}

/**
 * Razorpay refund entity nested in `refund.processed` webhook payload.
 */
@AllowNonWhitelisted()
export class RazorpayRefundDto {
  @ApiProperty()
  @IsString()
  id: string;

  @ApiProperty()
  @IsString()
  payment_id: string;

  @ApiProperty()
  @IsNumber()
  amount: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  currency?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({
    description: 'Acquirer settlement references (e.g. arn, utr).',
  })
  @IsObject()
  @IsOptional()
  acquirer_data?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  created_at?: number;
}

/**
 * Razorpay dispute entity nested in `payment.dispute.*` webhook payloads.
 */
@AllowNonWhitelisted()
export class RazorpayDisputeDto {
  @ApiProperty()
  @IsString()
  id: string;

  @ApiProperty()
  @IsString()
  payment_id: string;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  amount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  currency?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  reason_code?: string;

  @ApiPropertyOptional({
    description: 'Unix epoch evidence response deadline.',
  })
  @IsNumber()
  @IsOptional()
  respond_by?: number;

  @ApiPropertyOptional({ description: 'Amount deducted in smallest unit.' })
  @IsNumber()
  @IsOptional()
  amount_deducted?: number;

  @ApiPropertyOptional({
    description: 'Dispute phase (e.g. chargeback, pre_arbitration).',
  })
  @IsString()
  @IsOptional()
  phase?: string;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  created_at?: number;
}

/**
 * Wrapper for the refund entity in Razorpay webhook payload.
 */
export class RazorpayRefundEntityWrapperDto {
  @ApiProperty({ type: () => RazorpayRefundDto })
  @ValidateNested()
  @Type(() => RazorpayRefundDto)
  entity: RazorpayRefundDto;
}

/**
 * Wrapper for the dispute entity in Razorpay webhook payload.
 */
export class RazorpayDisputeEntityWrapperDto {
  @ApiProperty({ type: () => RazorpayDisputeDto })
  @ValidateNested()
  @Type(() => RazorpayDisputeDto)
  entity: RazorpayDisputeDto;
}

/**
 * The `payload` object in a Razorpay webhook event.
 */
export class RazorpayWebhookPayloadDto {
  @ApiPropertyOptional({ type: () => RazorpayPaymentEntityWrapperDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RazorpayPaymentEntityWrapperDto)
  payment?: RazorpayPaymentEntityWrapperDto;

  @ApiPropertyOptional({ type: () => RazorpayOrderEntityWrapperDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RazorpayOrderEntityWrapperDto)
  order?: RazorpayOrderEntityWrapperDto;

  @ApiPropertyOptional({ type: () => RazorpayRefundEntityWrapperDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RazorpayRefundEntityWrapperDto)
  refund?: RazorpayRefundEntityWrapperDto;

  @ApiPropertyOptional({ type: () => RazorpayDisputeEntityWrapperDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RazorpayDisputeEntityWrapperDto)
  dispute?: RazorpayDisputeEntityWrapperDto;
}

/**
 * Top-level Razorpay webhook request body.
 *
 * Annotated with `@AllowNonWhitelisted()` because Razorpay's schema evolves —
 * new fields must not cause 400 errors.
 *
 * @see https://razorpay.com/docs/webhooks/payloads/payments/
 */
@AllowNonWhitelisted()
export class RazorpayWebhookRequestDto {
  @ApiProperty({ description: 'Event name, e.g. "payment.captured".' })
  @IsString()
  event: string;

  @ApiProperty({ description: 'Always "event".' })
  @IsString()
  entity: string;

  @ApiPropertyOptional({ description: 'Unique event ID for deduplication.' })
  @IsString()
  @IsOptional()
  event_id?: string;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  created_at?: number;

  @ApiProperty({ type: () => RazorpayWebhookPayloadDto })
  @IsObject()
  @ValidateNested()
  @Type(() => RazorpayWebhookPayloadDto)
  payload: RazorpayWebhookPayloadDto;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  account_id?: string;
}
