import { DomainException } from '@shared/domain/exceptions/domain.exception';

/**
 * Raised when a requested WhatsApp template identifier is not registered in WHATSAPP_TEMPLATE_MAP.
 */
export class UnsupportedWhatsAppTemplateException extends DomainException {
  constructor(templateId: string) {
    super(`Unsupported WhatsApp template ID: "${templateId}"`);
  }
}
