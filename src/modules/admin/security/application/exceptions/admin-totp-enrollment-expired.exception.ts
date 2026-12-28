import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpEnrollmentExpiredException extends DomainException {
  constructor(
    message = 'TOTP enrollment session has expired. Please start enrollment again.',
  ) {
    super(message, 'ADMIN_TOTP_ENROLLMENT_EXPIRED');
  }
}
