import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminTotpRequiredException extends DomainException {
  constructor(
    message = 'Fresh TOTP verification is required to confirm this operation.',
  ) {
    super(message, 'ADMIN_TOTP_REQUIRED');
  }
}
