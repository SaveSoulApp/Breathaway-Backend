import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class UserReportNotFoundException extends DomainException {
  constructor(message = 'User report not found') {
    super(message);
  }
}
