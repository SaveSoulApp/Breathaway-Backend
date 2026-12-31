import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class SelfReportException extends DomainException {
  constructor(message = 'You cannot report yourself') {
    super(message);
  }
}
