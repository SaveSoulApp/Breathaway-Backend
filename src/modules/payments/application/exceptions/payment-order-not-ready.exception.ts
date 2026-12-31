import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Thrown when a refund or dispute webhook arrives for a recent `PENDING` order
 * whose capture fulfillment has not committed yet, signaling the gateway to retry.
 */
export class PaymentOrderNotReadyException extends HttpException {
  constructor(orderId: string) {
    super(
      `Payment order "${orderId}" is still PENDING; retry after fulfillment`,
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
