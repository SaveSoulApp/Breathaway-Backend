import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class LikeBlockedException extends DomainException {
  constructor() {
    super('Cannot like this user due to an active block relationship');
  }
}
