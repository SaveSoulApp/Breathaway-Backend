import { DisputeType } from '@prisma/client';

/**
 * Fired strictly post-commit when a customer chargeback / dispute / inquiry is opened
 * against a web payment order.
 */
export const PAYMENT_DISPUTED_EVENT = 'payment.disputed';

export class PaymentDisputedEvent {
  constructor(
    /** Internal ULID of the purchasing user (null if account was deleted). */
    public readonly userId: string | null,
    /** Internal ULID of the `PaymentOrder`. */
    public readonly orderId: string,
    /** Internal ULID of the `PaymentDispute`. */
    public readonly disputeId: string,
    /** Gateway dispute identifier. */
    public readonly gatewayDisputeId: string,
    /** Disputed amount in smallest currency unit. */
    public readonly amount: number,
    /** ISO-4217 currency code. */
    public readonly currency: string,
    /** Credits clawed back from the user's balance. */
    public readonly creditsRevoked: number,
    /** Number of active likes voided to cover unrecovered credit shortfall. */
    public readonly likesVoidedCount: number,
    /** Number of active matches dissolved because their like was voided. */
    public readonly matchesVoidedCount: number,
    /** Whether the user account was placed on SUSPENDED hold. */
    public readonly accountHeld: boolean,
    /** Classification of the dispute (`INQUIRY` vs `CHARGEBACK`). */
    public readonly disputeType: DisputeType = DisputeType.CHARGEBACK,
    /** Bank evidence deadline if provided by the gateway. */
    public readonly respondBy: Date | null = null,
    /** Counterpart user IDs whose active match was dissolved. */
    public readonly affectedCounterpartUserIds: string[] = [],
  ) {}
}
