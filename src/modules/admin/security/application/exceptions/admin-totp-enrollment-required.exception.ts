import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpEnrollmentRequiredException extends DomainException {
  constructor(
    message = 'TOTP enrollment is required before performing this operation.',
  ) {
    super(message, 'ADMIN_TOTP_ENROLLMENT_REQUIRED');
  }
}
