import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class ReportTargetNotFoundException extends DomainException {
  constructor(message = 'User to report was not found') {
    super(message);
  }
}
