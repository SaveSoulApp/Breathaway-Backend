import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Thrown when a permanently banned user attempts to authenticate or access protected resources.
 */
export class AccountBannedException extends DomainException {
  constructor(message = 'This account has been permanently banned') {
    super(message);
  }
}
