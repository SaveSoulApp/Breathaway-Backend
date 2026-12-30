import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class AlreadyReportedException extends DomainException {
  constructor(
    message = 'You already have an active report open for this user',
  ) {
    super(message);
  }
}
