import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AdminSubMismatchException extends DomainException {
  constructor(
    message = 'Google account subject does not match the registered administrator record.',
  ) {
    super(message, 'ADMIN_SUB_MISMATCH');
  }
}
