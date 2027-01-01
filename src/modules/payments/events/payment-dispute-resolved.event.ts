import { DisputeStatus } from '@prisma/client';

/**
 * Fired strictly post-commit when a payment dispute reaches a terminal outcome
 * (`WON` = BreathAway won, `LOST` = BreathAway lost).
 */
export const PAYMENT_DISPUTE_RESOLVED_EVENT = 'payment.dispute.resolved';

export class PaymentDisputeResolvedEvent {
  constructor(
    /** Internal ULID of the purchasing user (null if account was deleted). */
    public readonly userId: string | null,
    /** Internal ULID of the `PaymentOrder`. */
    public readonly orderId: string,
    /** Internal ULID of the `PaymentDispute`. */
    public readonly disputeId: string,
    /** Terminal dispute status (`WON` or `LOST`). */
    public readonly status: DisputeStatus,
    /** Credits restored to the user's balance if `WON`. */
    public readonly creditsRestored: number,
    /** Number of voided likes restored if `WON`. */
    public readonly likesRestoredCount: number,
    /** Number of dissolved matches reactivated if `WON`. */
    public readonly matchesRestoredCount: number,
    /** Whether the user's `SUSPENDED` hold was lifted automatically. */
    public readonly accountRestored: boolean,
  ) {}
}
