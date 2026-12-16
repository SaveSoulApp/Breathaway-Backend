import { NotificationType } from '@modules/notifications/enums/notification-type.enum';
import { WHATSAPP_TEMPLATE_MAP } from '@modules/notifications/whatsapp/whatsapp-template.registry';

describe('WhatsAppTemplateRegistry', () => {
  it('defines valid template names, descriptions, and unique placeholder keys for every registered entry', () => {
    const entries = Object.entries(WHATSAPP_TEMPLATE_MAP);
    expect(entries.length).toBeGreaterThan(0);

    for (const [notificationType, config] of entries) {
      expect(Object.values(NotificationType)).toContain(notificationType);
      expect(config).toBeDefined();
      expect(config?.template).toBeTruthy();
      expect(config?.language).toBeTruthy();
      expect(config?.description).toBeTruthy();

      const keys = config?.placeholders.map((p) => p.key) ?? [];
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
});
