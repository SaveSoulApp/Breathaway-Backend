import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Raised when a requested Email template identifier is not registered in EMAIL_TEMPLATE_MAP.
 */
export class UnsupportedEmailTemplateException extends DomainException {
  constructor(templateId: string) {
    super(`Unsupported Email template ID: "${templateId}"`);
  }
}
