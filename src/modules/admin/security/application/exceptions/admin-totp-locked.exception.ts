import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpLockedException extends DomainException {
  constructor(
    message = 'Too many failed TOTP attempts. Verification is temporarily locked.',
  ) {
    super(message, 'ADMIN_TOTP_LOCKED');
  }
}
