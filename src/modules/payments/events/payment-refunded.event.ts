/**
 * Fired strictly post-commit after an inbound web payment refund is recorded and
 * remaining unspent credits (if any) are revoked.
 */
export const PAYMENT_REFUNDED_EVENT = 'payment.refunded';

export class PaymentRefundedEvent {
  constructor(
    /** Internal ULID of the purchasing user (null if account was deleted). */
    public readonly userId: string | null,
    /** Internal ULID of the `PaymentOrder`. */
    public readonly orderId: string,
    /** Internal ULID of the `PaymentRefund`. */
    public readonly refundId: string,
    /** Internal ULID of the `REFUND` `Transaction`. */
    public readonly refundTransactionId: string,
    /** Refunded amount in smallest currency unit (e.g. paise / cents). */
    public readonly amount: number,
    /** ISO-4217 currency code. */
    public readonly currency: string,
    /** Credits clawed back from the user's spendable balance. */
    public readonly creditsRevoked: number,
    /** True when cumulative refunded amount reached the full order amount. */
    public readonly isFullRefund: boolean,
  ) {}
}
