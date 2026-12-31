import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Thrown when a referenced `PaymentDispute` cannot be found.
 */
export class PaymentDisputeNotFoundException extends HttpException {
  constructor(disputeId: string) {
    super(`Payment dispute "${disputeId}" not found`, HttpStatus.NOT_FOUND);
  }
}
