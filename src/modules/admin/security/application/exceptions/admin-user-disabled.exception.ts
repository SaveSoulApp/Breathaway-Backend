import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminUserDisabledException extends DomainException {
  constructor(message = 'Administrator account is disabled.') {
    super(message, 'ADMIN_USER_DISABLED');
  }
}
