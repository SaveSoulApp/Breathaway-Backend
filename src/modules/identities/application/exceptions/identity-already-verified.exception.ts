import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class IdentityAlreadyVerifiedException extends DomainException {
  constructor(message = 'You already have a verified identity of this type') {
    super(message, 'IDENTITY_ALREADY_VERIFIED');
  }
}
