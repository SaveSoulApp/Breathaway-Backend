import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminSelfModificationForbiddenException extends DomainException {
  constructor(message = 'You cannot disable your own administrator account.') {
    super(message, 'ADMIN_SELF_MODIFICATION_FORBIDDEN');
  }
}
