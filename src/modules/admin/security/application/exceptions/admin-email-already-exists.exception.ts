import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminEmailAlreadyExistsException extends DomainException {
  constructor(
    message = 'An administrator with this email address already exists.',
  ) {
    super(message, 'ADMIN_EMAIL_ALREADY_EXISTS');
  }
}
