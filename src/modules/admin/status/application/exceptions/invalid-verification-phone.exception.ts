import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Raised when the phone number provided to WhatsApp verification cannot be parsed as a valid E.164 number.
 */
export class InvalidVerificationPhoneException extends DomainException {
  constructor(
    message = 'Invalid phone number. Provide a valid international phone number (e.g., +919876543210).',
  ) {
    super(message);
  }
}
