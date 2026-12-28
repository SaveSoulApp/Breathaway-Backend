import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminSecurityTargetNotFoundException extends DomainException {
  constructor(message = 'Administrator record not found.') {
    super(message, 'ADMIN_SECURITY_TARGET_NOT_FOUND');
  }
}
