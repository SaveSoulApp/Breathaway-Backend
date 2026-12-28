import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminStepUpRequiredException extends DomainException {
  constructor(
    message = 'Step-up TOTP verification is required to access sensitive data.',
  ) {
    super(message, 'ADMIN_STEPUP_REQUIRED');
  }
}
