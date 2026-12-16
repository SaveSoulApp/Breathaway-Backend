import { EmailType } from '../enums/email-type.enum';
import type { TemplatePlaceholderDefinition } from '../interfaces/template-placeholder.interface';

/**
 * Configuration entry for each email template type.
 * - `templateFile`: filename (no extension) relative to the templates/ directory
 * - `subject`: Handlebars template string for the email subject line
 * - `description`: human-readable summary of the template purpose
 * - `placeholders`: structured placeholder metadata used for validation and admin UIs
 */
export interface EmailTemplateConfig {
  templateFile: string;
  subject: string;
  description: string;
  placeholders: readonly TemplatePlaceholderDefinition[];
}

/**
 * Registry mapping every EmailType to its template configuration.
 *
 * To add a new email type:
 *   1. Add the value to EmailType enum
 *   2. Create the corresponding .hbs content file in templates/
 *   3. Add its entry here — no other files need changing
 */
export const EMAIL_TEMPLATE_MAP: Record<EmailType, EmailTemplateConfig> = {
  [EmailType.WELCOME]: {
    templateFile: 'welcome',
    subject: 'Welcome to BreathAway{{#if name}}, {{name}}{{/if}}! 🌬️',
    description: 'Onboarding welcome email sent after user registration.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the subject and greeting.',
        example: 'Priya',
      },
      {
        key: 'ctaUrl',
        label: 'Onboarding CTA URL',
        type: 'string',
        required: false,
        description:
          'Relative path or absolute URL for the Complete Profile CTA.',
        example: '/explore',
        defaultValue: '/explore',
      },
    ],
  },
  [EmailType.LIKE_SENT]: {
    templateFile: 'like-sent',
    subject: 'Your like has been sent! 💌',
    description:
      'Confirmation email sent to the sender after recording a secret like.',
    placeholders: [
      {
        key: 'name',
        label: 'Sender First Name',
        type: 'string',
        required: false,
        description: 'Sender first name shown in the greeting.',
        example: 'Alex',
      },
      {
        key: 'targetMaskedValue',
        label: 'Target Masked Value',
        type: 'string',
        required: true,
        description:
          'Masked phone number or social handle of the liked person.',
        example: '+91 •••••3210',
      },
      {
        key: 'targetLabel',
        label: 'Target Label',
        type: 'string',
        required: false,
        description: 'Optional contact nickname assigned by the sender.',
        example: 'College Friend',
      },
      {
        key: 'intent',
        label: 'Like Intent',
        type: 'string',
        required: false,
        description: 'Intent tag selected when sending the like.',
        example: 'CRUSH',
      },
      {
        key: 'expiresAt',
        label: 'Expiration Date',
        type: 'string',
        required: false,
        description: 'Formatted expiration date for the pending like.',
        example: '2026-12-31',
      },
      {
        key: 'notifyRecipientAnonymously',
        label: 'Notify Recipient Anonymously',
        type: 'boolean',
        required: false,
        description:
          'Controls whether silent vs. anonymous-alert copy is shown.',
        example: true,
        defaultValue: true,
      },
    ],
  },
  [EmailType.NEW_MATCH]: {
    templateFile: 'new-match',
    subject: "It's a Match{{#if name}}, {{name}}{{/if}}! 💫",
    description:
      'Mutual match announcement email sent to matched participants.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the subject and greeting.',
        example: 'Alex',
      },
      {
        key: 'matchName',
        label: 'Matched User Name',
        type: 'string',
        required: false,
        description: 'Display name of the matched user.',
        example: 'Priya',
      },
      {
        key: 'matchAvatarUrl',
        label: 'Matched User Avatar URL',
        type: 'string',
        required: false,
        description: 'Optional profile picture URL for the matched user.',
        example: 'https://breathaway.app/avatar.jpg',
      },
      {
        key: 'chatUrl',
        label: 'Chat Deep Link',
        type: 'string',
        required: false,
        description: 'Relative path or absolute URL to the match conversation.',
        example: '/matches/match-123',
        defaultValue: '/matches',
      },
    ],
  },
  [EmailType.NEW_MESSAGE]: {
    templateFile: 'new-message',
    subject: '{{senderName}} sent you a message 💬',
    description:
      'Chat message notification email with optional message preview.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the intro line.',
        example: 'Alex',
      },
      {
        key: 'senderName',
        label: 'Sender Name',
        type: 'string',
        required: true,
        description: 'Name of the user who sent the message.',
        example: 'Priya',
      },
      {
        key: 'messagePreview',
        label: 'Message Preview',
        type: 'string',
        required: false,
        description: 'Truncated preview snippet of the chat message.',
        example: 'Hey! How is your week going?',
      },
      {
        key: 'chatUrl',
        label: 'Chat Deep Link',
        type: 'string',
        required: false,
        description:
          'Relative path or absolute URL to reply in the conversation.',
        example: '/matches/match-123',
        defaultValue: '/matches',
      },
    ],
  },
  [EmailType.CREDIT_UPDATE]: {
    templateFile: 'credit-update',
    subject: 'Your BreathAway credits have been updated',
    description: 'Account credit balance adjustment notification email.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'creditChange',
        label: 'Credit Change',
        type: 'number',
        required: true,
        description: 'Signed number of credits added (+) or deducted (-).',
        example: 5,
      },
      {
        key: 'creditBalance',
        label: 'Updated Credit Balance',
        type: 'number',
        required: true,
        description: 'Resulting total credit balance.',
        example: 15,
      },
      {
        key: 'reason',
        label: 'Update Reason',
        type: 'string',
        required: false,
        description: 'Human-readable reason for the credit adjustment.',
        example: 'Promotional credit bonus',
      },
    ],
  },
  [EmailType.CREDITS_PURCHASED]: {
    templateFile: 'credits-purchased',
    subject: 'Credits Purchase Confirmed! 💳',
    description:
      'Receipt email sent after a successful credit bundle purchase.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'creditsAdded',
        label: 'Credits Added',
        type: 'number',
        required: true,
        description: 'Number of credits added by the purchase.',
        example: 10,
      },
      {
        key: 'creditBalance',
        label: 'Total Credit Balance',
        type: 'number',
        required: true,
        description: 'New total credit balance after purchase.',
        example: 25,
      },
      {
        key: 'transactionId',
        label: 'Transaction Reference ID',
        type: 'string',
        required: false,
        description: 'Gateway transaction ID or receipt reference.',
        example: 'txn_test_12345',
      },
      {
        key: 'expiresAt',
        label: 'Bundle Expiration Date',
        type: 'string',
        required: false,
        description:
          'Optional formatted expiration date of the purchased credits.',
        example: '2027-06-30',
      },
    ],
  },
  [EmailType.SYSTEM_ALERT]: {
    templateFile: 'system-alert',
    subject: '{{alertTitle}} — BreathAway',
    description: 'Configurable system announcement or operational alert email.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'alertTitle',
        label: 'Alert Title',
        type: 'string',
        required: true,
        description: 'Short title displayed in the email subject and heading.',
        example: 'Scheduled Maintenance Notice',
      },
      {
        key: 'alertMessage',
        label: 'Alert Message',
        type: 'string',
        required: true,
        description: 'Main body text describing the alert.',
        example: 'All BreathAway services are operating normally.',
      },
      {
        key: 'alertSeverity',
        label: 'Alert Severity',
        type: 'string',
        required: false,
        description: 'Visual alert banner style.',
        example: 'info',
        defaultValue: 'info',
        allowedValues: ['info', 'success', 'warning', 'danger'],
      },
      {
        key: 'ctaLabel',
        label: 'CTA Button Label',
        type: 'string',
        required: false,
        description:
          'Optional label for the CTA button when ctaUrl is provided.',
        example: 'View Details',
      },
      {
        key: 'ctaUrl',
        label: 'CTA Button URL',
        type: 'string',
        required: false,
        description:
          'Optional relative path or absolute URL for the CTA button.',
        example: '/explore',
      },
    ],
  },
  [EmailType.BUNDLE_EXPIRY_WARNING]: {
    templateFile: 'bundle-expiry-warning',
    subject:
      '{{#if isUrgent}}Urgent: {{count}} {{#if (eq count 1)}}credit{{else}}credits{{/if}} expiring soon! ⏳{{else}}Reminder: {{count}} {{#if (eq count 1)}}credit{{else}}credits{{/if}} expiring on {{expiryDate}} ⏳{{/if}}',
    description:
      'Reminder email warning users of upcoming credit bundle expiry.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'count',
        label: 'Expiring Credits Count',
        type: 'number',
        required: true,
        description: 'Number of credits scheduled to expire.',
        example: 3,
      },
      {
        key: 'expiryDate',
        label: 'Expiry Date',
        type: 'string',
        required: true,
        description: 'Formatted expiration date string.',
        example: '2026-12-21',
      },
      {
        key: 'daysRemaining',
        label: 'Days Remaining',
        type: 'number',
        required: true,
        description: 'Whole number of days until expiration.',
        example: 7,
      },
      {
        key: 'isUrgent',
        label: 'Urgent Flag',
        type: 'boolean',
        required: false,
        description:
          'Renders urgent warning styling when true (<= 2 days remaining).',
        example: false,
        defaultValue: false,
      },
    ],
  },
  [EmailType.LIKES_EXPIRED]: {
    templateFile: 'likes-expired',
    subject: 'Update on your pending likes ⏳',
    description: 'Notification email summarizing expired unmatched likes.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'count',
        label: 'Expired Likes Count',
        type: 'number',
        required: true,
        description: 'Number of pending likes that expired.',
        example: 2,
      },
      {
        key: 'expiryDate',
        label: 'Expiry Date',
        type: 'string',
        required: true,
        description: 'Formatted date when the likes expired.',
        example: '2026-12-14',
      },
    ],
  },
  [EmailType.IDENTITY_ADDED]: {
    templateFile: 'identity-added',
    subject: 'Security Alert: New {{identityType}} added to your account 🔒',
    description:
      'Security notification email sent when a new identity is linked.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'identityType',
        label: 'Identity Type',
        type: 'string',
        required: true,
        description: 'Type of identity added (e.g., Phone, Email, Instagram).',
        example: 'Email',
      },
      {
        key: 'maskedValue',
        label: 'Masked Identity Value',
        type: 'string',
        required: true,
        description: 'Masked representation of the linked identity.',
        example: 'a••••x@example.com',
      },
      {
        key: 'addedAt',
        label: 'Added Timestamp',
        type: 'string',
        required: false,
        description: 'Formatted timestamp when the identity was added.',
        example: '2026-12-14 18:00 UTC',
      },
      {
        key: 'isVerified',
        label: 'Verification Status',
        type: 'boolean',
        required: false,
        description: 'Whether the newly linked identity is already verified.',
        example: true,
        defaultValue: true,
      },
    ],
  },
  [EmailType.IDENTITY_REMOVED]: {
    templateFile: 'identity-removed',
    subject: 'Security Alert: {{identityType}} removed from your account 🔒',
    description:
      'Security notification email sent when an identity is unlinked.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'identityType',
        label: 'Identity Type',
        type: 'string',
        required: true,
        description:
          'Type of identity removed (e.g., Phone, Email, Instagram).',
        example: 'Instagram',
      },
      {
        key: 'maskedValue',
        label: 'Masked Identity Value',
        type: 'string',
        required: true,
        description: 'Masked representation of the removed identity.',
        example: '@a••••x',
      },
      {
        key: 'removedAt',
        label: 'Removed Timestamp',
        type: 'string',
        required: false,
        description: 'Formatted timestamp when the identity was removed.',
        example: '2026-12-14 18:00 UTC',
      },
    ],
  },
  [EmailType.CREDITS_USED]: {
    templateFile: 'credits-used',
    subject:
      'You used {{creditsUsed}} {{#if (eq creditsUsed 1)}}credit{{else}}credits{{/if}} on BreathAway ✨',
    description: 'Confirmation email sent when credits are consumed.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'creditsUsed',
        label: 'Credits Used',
        type: 'number',
        required: true,
        description: 'Number of credits deducted.',
        example: 1,
      },
      {
        key: 'creditBalance',
        label: 'Remaining Credit Balance',
        type: 'number',
        required: true,
        description: 'Remaining total credit balance.',
        example: 9,
      },
      {
        key: 'usedAt',
        label: 'Used Timestamp',
        type: 'string',
        required: false,
        description: 'Formatted timestamp when the credits were spent.',
        example: '2026-12-14 18:00 UTC',
      },
    ],
  },
  [EmailType.DEVICE_ADDED]: {
    templateFile: 'device-added',
    subject: 'Security Alert: New device added to your BreathAway account 📱',
    description:
      'Security notification email sent when a new device registers.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'platform',
        label: 'Device Platform',
        type: 'string',
        required: true,
        description: 'Platform of the newly registered device.',
        example: 'IOS',
      },
      {
        key: 'deviceId',
        label: 'Device Identifier',
        type: 'string',
        required: false,
        description: 'Unique device identifier or model name.',
        example: 'iPhone 16 Pro',
      },
      {
        key: 'appVersion',
        label: 'App Version',
        type: 'string',
        required: false,
        description: 'Application version running on the device.',
        example: '1.2.0',
      },
      {
        key: 'addedAt',
        label: 'Added Timestamp',
        type: 'string',
        required: false,
        description: 'Formatted timestamp when the device was added.',
        example: '2026-12-14 18:00 UTC',
      },
    ],
  },
  [EmailType.LIKE_WITHDRAWN]: {
    templateFile: 'like-withdrawn',
    subject: 'Like Withdrawn — BreathAway',
    description:
      'Confirmation email sent when a user withdraws a pending like.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'targetMaskedValue',
        label: 'Target Masked Value',
        type: 'string',
        required: true,
        description: 'Masked value of the withdrawn like target.',
        example: '+91 •••••3210',
      },
      {
        key: 'targetLabel',
        label: 'Target Label',
        type: 'string',
        required: false,
        description: 'Optional custom label given to the target.',
        example: 'College Friend',
      },
      {
        key: 'withdrawnAt',
        label: 'Withdrawn Timestamp',
        type: 'string',
        required: false,
        description: 'Formatted timestamp when the like was withdrawn.',
        example: '2026-12-14 18:00 UTC',
      },
    ],
  },
  [EmailType.DSAR_EXPORT_READY]: {
    templateFile: 'dsar-export-ready',
    subject: 'Your BreathAway Personal Data Archive is Ready 📦',
    description: 'Notification email sent when a GDPR DSAR archive is ready.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'expiresAt',
        label: 'Archive Expiration Date',
        type: 'string',
        required: false,
        description: 'Formatted expiration date for downloading the archive.',
        example: '2026-12-21',
      },
    ],
  },
  [EmailType.EMAIL_VERIFICATION_OTP]: {
    templateFile: 'email-verification-otp',
    subject: 'Your BreathAway verification code is here 🔒',
    description: 'Transactional OTP email sent to verify a user email address.',
    placeholders: [
      {
        key: 'name',
        label: 'Recipient First Name',
        type: 'string',
        required: false,
        description: 'Recipient first name used in the greeting.',
        example: 'Alex',
      },
      {
        key: 'otp',
        label: 'Verification Code (OTP)',
        type: 'string',
        required: true,
        description: '6-digit numeric verification code.',
        example: '123456',
      },
      {
        key: 'expiresInMinutes',
        label: 'OTP Validity (Minutes)',
        type: 'number',
        required: false,
        description:
          'Validity duration in minutes (defaults to 10 in template).',
        example: 10,
        defaultValue: 10,
      },
    ],
  },
};
