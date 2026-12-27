import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

/**
 * Export payload item for `subscriptions.json`.
 */
export class DsarSubscriptionExportDto {
  @ApiProperty({
    description: 'Human-readable name of the subscribed plan',
    example: 'Premium Monthly',
  })
  @Expose()
  planName: string;

  @ApiProperty({
    description: 'Human-readable subscription status',
    example: 'Active',
  })
  @Expose()
  status: string;

  @ApiProperty({
    description: 'Human-readable billing store platform',
    example: 'Apple App Store',
  })
  @Expose()
  store: string;

  @ApiProperty({
    description: 'Start of the current billing period',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  currentPeriodStart: string;

  @ApiProperty({
    description: 'End of the current billing period',
    example: '2026-02-01T00:00:00.000Z',
  })
  @Expose()
  currentPeriodEnd: string;

  @ApiProperty({
    description: 'Whether auto-renewal is enabled for this subscription',
    example: true,
  })
  @Expose()
  autoRenewing: boolean;

  @ApiPropertyOptional({
    description: 'Amount paid in major currency units',
    example: 499,
    nullable: true,
  })
  @Expose()
  pricePaid: number | null;

  @ApiPropertyOptional({
    description: 'ISO 4217 currency code',
    example: 'INR',
    nullable: true,
  })
  @Expose()
  currency: string | null;

  @ApiPropertyOptional({
    description: 'ISO 3166-1 alpha-2 billing country code',
    example: 'IN',
    nullable: true,
  })
  @Expose()
  countryCode: string | null;

  @ApiPropertyOptional({
    description: 'Timestamp when the subscription was cancelled, if applicable',
    example: null,
    nullable: true,
  })
  @Expose()
  cancelledAt: string | null;

  @ApiProperty({
    description: 'Timestamp when the subscription expires',
    example: '2026-02-01T00:00:00.000Z',
  })
  @Expose()
  expiresAt: string;

  @ApiProperty({
    description: 'Timestamp when the subscription was initially purchased',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  purchasedAt: string;
}

/**
 * Payment order item included inside `orders_and_transactions.json`.
 */
export class DsarPaymentOrderExportDto {
  @ApiProperty({
    description: 'Human-readable name of the purchased plan',
    example: 'Like Pack (10)',
  })
  @Expose()
  planName: string;

  @ApiProperty({
    description: 'Final charged amount in major currency units',
    example: 299,
  })
  @Expose()
  amount: number;

  @ApiPropertyOptional({
    description: 'Original amount before discount in major currency units',
    example: 399,
    nullable: true,
  })
  @Expose()
  originalAmount: number | null;

  @ApiPropertyOptional({
    description: 'Discount amount applied in major currency units',
    example: 100,
    nullable: true,
  })
  @Expose()
  discountAmount: number | null;

  @ApiProperty({
    description: 'ISO 4217 currency code',
    example: 'INR',
  })
  @Expose()
  currency: string;

  @ApiProperty({
    description: 'Human-readable payment gateway name',
    example: 'Razorpay',
  })
  @Expose()
  gateway: string;

  @ApiProperty({
    description: 'Human-readable order status',
    example: 'Paid',
  })
  @Expose()
  status: string;

  @ApiProperty({
    description: 'External gateway order reference for receipt correlation',
    example: 'order_Nx123456789',
  })
  @Expose()
  orderReference: string;

  @ApiProperty({
    description: 'Timestamp when the payment order was initiated',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  orderedAt: string;
}

/**
 * Gateway transaction item included inside `orders_and_transactions.json`.
 */
export class DsarTransactionExportDto {
  @ApiProperty({
    description: 'Human-readable payment gateway name',
    example: 'Razorpay',
  })
  @Expose()
  gateway: string;

  @ApiProperty({
    description:
      'External gateway transaction reference for receipt correlation',
    example: 'pay_Nx123456789',
  })
  @Expose()
  transactionReference: string;

  @ApiProperty({
    description: 'Human-readable transaction type',
    example: 'Purchase',
  })
  @Expose()
  type: string;

  @ApiProperty({
    description: 'Human-readable transaction status',
    example: 'Completed',
  })
  @Expose()
  status: string;

  @ApiPropertyOptional({
    description: 'Human-readable purchase channel',
    example: 'Web',
    nullable: true,
  })
  @Expose()
  channel: string | null;

  @ApiProperty({
    description: 'Purchased store product identifier',
    example: 'likes_10',
  })
  @Expose()
  productCode: string;

  @ApiPropertyOptional({
    description: 'Number of credits granted by this transaction',
    example: 10,
    nullable: true,
  })
  @Expose()
  creditsGranted: number | null;

  @ApiPropertyOptional({
    description: 'Transaction amount in major currency units',
    example: 299,
    nullable: true,
  })
  @Expose()
  amount: number | null;

  @ApiPropertyOptional({
    description: 'ISO 4217 currency code',
    example: 'INR',
    nullable: true,
  })
  @Expose()
  currency: string | null;

  @ApiProperty({
    description: 'Timestamp when the transaction occurred at the gateway',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  occurredAt: string;

  @ApiProperty({
    description: 'Timestamp when the transaction was recorded',
    example: '2026-01-01T00:00:01.000Z',
  })
  @Expose()
  recordedAt: string;
}

/**
 * Export payload for `orders_and_transactions.json`.
 */
export class DsarOrdersAndTransactionsExportDto {
  @ApiProperty({
    description: 'Initiated payment orders',
    type: [DsarPaymentOrderExportDto],
  })
  @Expose()
  @Type(() => DsarPaymentOrderExportDto)
  paymentOrders: DsarPaymentOrderExportDto[];

  @ApiProperty({
    description: 'Settled or attempted gateway transactions',
    type: [DsarTransactionExportDto],
  })
  @Expose()
  @Type(() => DsarTransactionExportDto)
  transactions: DsarTransactionExportDto[];
}

/**
 * Export payload item for `credits_ledger.json`.
 */
export class DsarCreditLedgerExportDto {
  @ApiProperty({
    description: 'Credit quantity (positive or negative delta)',
    example: 10,
  })
  @Expose()
  amount: number;

  @ApiProperty({
    description: 'Human-readable ledger entry type',
    example: 'Credit added',
  })
  @Expose()
  entryType: string;

  @ApiProperty({
    description: 'Human-readable source of the credit entry',
    example: 'Purchase',
  })
  @Expose()
  source: string;

  @ApiPropertyOptional({
    description: 'Expiration timestamp for credit grants, if applicable',
    example: '2026-04-01T00:00:00.000Z',
    nullable: true,
  })
  @Expose()
  expiresAt: string | null;

  @ApiProperty({
    description: 'Timestamp when the credit ledger entry was recorded',
    example: '2026-01-01T00:00:00.000Z',
  })
  @Expose()
  recordedAt: string;
}
