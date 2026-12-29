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
 * Checkout Session object inside Stripe webhook `data.object`.
 */
@AllowNonWhitelisted()
export class StripeWebhookCheckoutSessionDto {
  @ApiPropertyOptional({
    description: 'Stripe Checkout Session identifier (cs_...).',
  })
  @IsString()
  @IsOptional()
  id?: string;

  @ApiPropertyOptional({
    description: 'PaymentIntent identifier or expanded object (pi_...).',
  })
  @Transform(({ value }: { value: unknown }): string | undefined => {
    if (typeof value === 'string') return value;
    if (
      value &&
      typeof value === 'object' &&
      'id' in value &&
      typeof (value as { id?: unknown }).id === 'string'
    ) {
      return (value as { id: string }).id;
    }
    return undefined;
  })
  @IsString()
  @IsOptional()
  payment_intent?: string;

  @ApiPropertyOptional({
    description:
      'Payment status of the Checkout Session ("paid", "unpaid", "no_payment_required").',
  })
  @IsString()
  @IsOptional()
  payment_status?: string;

  @ApiPropertyOptional({
    description:
      'Lifecycle status of the Checkout Session ("open", "complete", "expired").',
  })
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({
    description: 'Merchant receipt reference passed as client_reference_id.',
  })
  @IsString()
  @IsOptional()
  client_reference_id?: string;

  @ApiPropertyOptional({
    description: 'Total amount in smallest currency unit.',
  })
  @IsNumber()
  @IsOptional()
  amount_total?: number;

  @ApiPropertyOptional({ description: 'Three-letter ISO currency code.' })
  @IsString()
  @IsOptional()
  currency?: string;
}

/**
 * Data wrapper in Stripe webhook event payload.
 */
@AllowNonWhitelisted()
export class StripeWebhookDataDto {
  @ApiPropertyOptional({ type: () => StripeWebhookCheckoutSessionDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => StripeWebhookCheckoutSessionDto)
  object?: StripeWebhookCheckoutSessionDto;
}

/**
 * Top-level Stripe webhook request body (`Stripe.Event`).
 *
 * Annotated with `@AllowNonWhitelisted()` because Stripe webhook objects contain
 * many evolving fields across API versions that must not trigger 400 rejection.
 */
@AllowNonWhitelisted()
export class StripeWebhookRequestDto {
  @ApiPropertyOptional({ description: 'Stripe event identifier (evt_...).' })
  @IsString()
  @IsOptional()
  id?: string;

  @ApiPropertyOptional({
    description:
      'Stripe event type, e.g. "checkout.session.completed", "checkout.session.async_payment_succeeded".',
  })
  @IsString()
  @IsOptional()
  type?: string;

  @ApiPropertyOptional({ type: () => StripeWebhookDataDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => StripeWebhookDataDto)
  data?: StripeWebhookDataDto;
}
