import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Thrown when an admin attempts to manually resolve a dispute that is already
 * in a terminal state (`WON`, `LOST`, or `CLOSED`).
 */
export class PaymentDisputeAlreadyResolvedException extends HttpException {
  constructor(disputeId: string, status: string) {
    super(
      `Payment dispute "${disputeId}" is already in terminal status "${status}"`,
      HttpStatus.CONFLICT,
    );
  }
}
