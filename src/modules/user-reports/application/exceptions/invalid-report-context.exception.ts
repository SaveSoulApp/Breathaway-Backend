import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class InvalidReportContextException extends DomainException {
  constructor(
    message = 'Referenced chat room or message does not belong to this user interaction',
  ) {
    super(message);
  }
}
