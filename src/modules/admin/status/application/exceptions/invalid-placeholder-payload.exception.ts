import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Raised when supplied placeholders violate a template's registered schema
 * (e.g., missing required keys, unknown keys, type mismatch, or disallowed enum value).
 */
export class InvalidPlaceholderPayloadException extends DomainException {
  constructor(message: string) {
    super(message);
  }
}
