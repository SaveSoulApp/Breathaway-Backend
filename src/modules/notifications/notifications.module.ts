import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { FirebaseModule } from '@modules/firebase/firebase.module';
import { PreferencesModule } from '@modules/preferences/preferences.module';

import { BrevoEmailAdapter } from './email/adapters/brevo.email.adapter';
import { EMAIL_ADAPTER_TOKEN } from './email/adapters/email-adapter.interface';
import { FailoverEmailAdapter } from './email/adapters/failover.email.adapter';
import { MailgunEmailAdapter } from './email/adapters/mailgun.email.adapter';
import { ResendEmailAdapter } from './email/adapters/resend.email.adapter';
import { SendGridEmailAdapter } from './email/adapters/sendgrid.email.adapter';
import { EmailService } from './email/email.service';
import { NotificationEventsListener } from './listeners/notification-events.listener';
import { NotificationsAdminController } from './notifications-admin.controller';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { FcmProviderService } from './providers/fcm.provider.service';
import { WhatsAppProviderService } from './providers/whatsapp.provider.service';
import { NotificationRecipientResolverService } from './recipient/notification-recipient-resolver.service';
import { LiteAppWhatsAppAdapter } from './whatsapp/adapters/liteapp.whatsapp.adapter';
import { WHATSAPP_ADAPTER_TOKEN } from './whatsapp/adapters/whatsapp-adapter.interface';
import { WhatsAppDeliveryRetryService } from './whatsapp/whatsapp-delivery-retry.service';
import { WhatsAppRetryEligibilityService } from './whatsapp/whatsapp-retry-eligibility.service';

/**
 * Encapsulates multi-channel notification delivery (in-app, Push/FCM, Email, WhatsApp),
 * domain-event listeners, recipient resolution, and WhatsApp delivery tracking/retry.
 *
 * Imports:
 *   - FirebaseModule: provides FCM messaging client used by `FcmProviderService`.
 *   - PreferencesModule: enforces user channel opt-in/opt-out preferences before delivery.
 *   - IdentityCryptoModule: decrypts user contact identities (email/phone) and tracker payloads.
 *
 * Exports:
 *   - NotificationsService: core dispatch/inbox API shared with maintenance and tests.
 *   - EmailService: Handlebars-rendered email dispatch via `EMAIL_ADAPTER_TOKEN` (`FailoverEmailAdapter`).
 *   - WhatsAppProviderService: template dispatch via `WHATSAPP_ADAPTER_TOKEN` (`LiteAppWhatsAppAdapter`).
 *   - WhatsAppDeliveryRetryService: tracker creation, status polling, and backoff retries.
 *   - WhatsAppRetryEligibilityService: consent, superseding, and session activity gates for retries.
 *   - NotificationRecipientResolverService: resolves verified recipient emails/phones and names.
 */
@Module({
  imports: [FirebaseModule, PreferencesModule, IdentityCryptoModule],
  controllers: [NotificationsController, NotificationsAdminController],
  providers: [
    NotificationsService,
    NotificationEventsListener,
    FcmProviderService,
    WhatsAppProviderService,
    WhatsAppDeliveryRetryService,
    WhatsAppRetryEligibilityService,
    // WhatsApp adapter concrete implementations
    LiteAppWhatsAppAdapter,
    // Factory provider: selects the active WhatsApp adapter at runtime
    {
      provide: WHATSAPP_ADAPTER_TOKEN,
      inject: [ConfigService, LiteAppWhatsAppAdapter],
      useFactory: (config: ConfigService, liteApp: LiteAppWhatsAppAdapter) => {
        const provider = config.get<string>('WHATSAPP_PROVIDER') ?? 'liteapp';
        if (provider === 'liteapp') return liteApp;
        return liteApp;
      },
    },
    // Email adapter concrete implementations
    SendGridEmailAdapter,
    MailgunEmailAdapter,
    BrevoEmailAdapter,
    ResendEmailAdapter,
    FailoverEmailAdapter,
    // Active email adapter provided to EmailService (cascading failover)
    {
      provide: EMAIL_ADAPTER_TOKEN,
      useExisting: FailoverEmailAdapter,
    },
    EmailService,
    NotificationRecipientResolverService,
  ],
  exports: [
    NotificationsService,
    EmailService,
    WhatsAppProviderService,
    WhatsAppDeliveryRetryService,
    WhatsAppRetryEligibilityService,
    NotificationRecipientResolverService,
    WHATSAPP_ADAPTER_TOKEN,
  ],
})
export class NotificationsModule {}
