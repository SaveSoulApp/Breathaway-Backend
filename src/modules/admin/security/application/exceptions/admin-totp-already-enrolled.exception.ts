import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpAlreadyEnrolledException extends DomainException {
  constructor(
    message = 'TOTP is already enrolled for this administrator account.',
  ) {
    super(message, 'ADMIN_TOTP_ALREADY_ENROLLED');
  }
}
