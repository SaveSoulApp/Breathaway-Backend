import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Thrown when a temporarily suspended user attempts to authenticate or access protected resources.
 */
export class AccountSuspendedException extends DomainException {
  constructor(message = 'This account is currently suspended') {
    super(message);
  }
}
