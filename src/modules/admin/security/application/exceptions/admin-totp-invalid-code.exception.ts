import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpInvalidCodeException extends DomainException {
  constructor(message = 'Invalid or already used TOTP verification code.') {
    super(message, 'ADMIN_TOTP_INVALID');
  }
}
