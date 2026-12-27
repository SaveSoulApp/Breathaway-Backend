import { DomainException } from '@shared/domain/exceptions/domain.exception';

export class InvalidMaskedHintException extends DomainException {
  constructor(message = 'Invalid masked identity hint configuration') {
    super(message);
  }
}
