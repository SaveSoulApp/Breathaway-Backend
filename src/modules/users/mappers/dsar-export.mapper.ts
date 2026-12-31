import {
  AuthCredentialType,
  ConsentChannel,
  ConsentSource,
  CreditSource,
  CreditTransactionType,
  DevicePlatform,
  GenderType,
  IdentityType,
  IntentType,
  LegalConsentContext,
  LegalDocumentType,
  LikeStatus,
  MatchStatus,
  PaymentGateway,
  PaymentOrderStatus,
  Prisma,
  StorePlatform,
  SubscriptionStatus,
  TransactionChannel,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';

import { NotificationCategory } from '@modules/notifications/enums/notification-category.enum';
import { NotificationType } from '@modules/notifications/enums/notification-type.enum';

import {
  DsarAuditLogExportDto,
  DsarChatRoomExportDto,
  DsarConsentsAndPreferencesExportDto,
  DsarCreditLedgerExportDto,
  DsarDeviceExportDto,
  DsarIdentitiesExportDto,
  DsarInteractionsExportDto,
  DsarLegalConsentExportDto,
  DsarManifestExportDto,
  DsarNotificationExportDto,
  DsarOrdersAndTransactionsExportDto,
  DsarProfileExportDto,
  DsarSubscriptionExportDto,
} from '../dto';

const GENDER_LABELS: Record<GenderType, string> = {
  [GenderType.MALE]: 'Male',
  [GenderType.FEMALE]: 'Female',
  [GenderType.NONBINARY]: 'Non-binary',
  [GenderType.OTHER]: 'Other',
};

const IDENTITY_TYPE_LABELS: Record<IdentityType, string> = {
  [IdentityType.PHONE]: 'Phone number',
  [IdentityType.EMAIL]: 'Email address',
  [IdentityType.INSTAGRAM]: 'Instagram',
  [IdentityType.LINKEDIN]: 'LinkedIn',
  [IdentityType.TWITTER]: 'X (Twitter)',
  [IdentityType.OTHER]: 'Other',
};

const AUTH_CREDENTIAL_TYPE_LABELS: Record<AuthCredentialType, string> = {
  [AuthCredentialType.PHONE]: 'Phone number',
  [AuthCredentialType.EMAIL]: 'Email address',
};

const DEVICE_PLATFORM_LABELS: Record<DevicePlatform, string> = {
  [DevicePlatform.ANDROID]: 'Android',
  [DevicePlatform.IOS]: 'iOS',
  [DevicePlatform.WEB]: 'Web',
};

const SUBSCRIPTION_STATUS_LABELS: Record<SubscriptionStatus, string> = {
  [SubscriptionStatus.ACTIVE]: 'Active',
  [SubscriptionStatus.EXPIRED]: 'Expired',
  [SubscriptionStatus.CANCELLED]: 'Cancelled',
  [SubscriptionStatus.GRACE_PERIOD]: 'Grace period',
  [SubscriptionStatus.REVOKED]: 'Revoked',
  [SubscriptionStatus.PAUSED]: 'Paused',
};

const STORE_PLATFORM_LABELS: Record<StorePlatform, string> = {
  [StorePlatform.APPLE]: 'Apple App Store',
  [StorePlatform.GOOGLE]: 'Google Play Store',
};

const PAYMENT_GATEWAY_LABELS: Record<PaymentGateway, string> = {
  [PaymentGateway.REVENUECAT]: 'RevenueCat',
  [PaymentGateway.RAZORPAY]: 'Razorpay',
  [PaymentGateway.CASHFREE]: 'Cashfree',
  [PaymentGateway.EASEBUZZ]: 'Easebuzz',
  [PaymentGateway.DECENTRO]: 'Decentro',
  [PaymentGateway.STRIPE]: 'Stripe',
};

const PAYMENT_ORDER_STATUS_LABELS: Record<PaymentOrderStatus, string> = {
  [PaymentOrderStatus.PENDING]: 'Pending',
  [PaymentOrderStatus.PAID]: 'Paid',
  [PaymentOrderStatus.FAILED]: 'Failed',
  [PaymentOrderStatus.EXPIRED]: 'Expired',
  [PaymentOrderStatus.PARTIALLY_REFUNDED]: 'Partially refunded',
  [PaymentOrderStatus.REFUNDED]: 'Refunded',
  [PaymentOrderStatus.DISPUTED]: 'Disputed',
  [PaymentOrderStatus.CHARGED_BACK]: 'Charged back',
};

const TRANSACTION_TYPE_LABELS: Record<TransactionType, string> = {
  [TransactionType.PURCHASE]: 'Purchase',
  [TransactionType.REFUND]: 'Refund',
  [TransactionType.CHARGEBACK]: 'Chargeback',
};

const TRANSACTION_STATUS_LABELS: Record<TransactionStatus, string> = {
  [TransactionStatus.PENDING]: 'Pending',
  [TransactionStatus.COMPLETED]: 'Completed',
  [TransactionStatus.FAILED]: 'Failed',
  [TransactionStatus.REFUNDED]: 'Refunded',
  [TransactionStatus.DISPUTED]: 'Disputed',
  [TransactionStatus.CHARGED_BACK]: 'Charged back',
};

const TRANSACTION_CHANNEL_LABELS: Record<TransactionChannel, string> = {
  [TransactionChannel.IOS]: 'iOS',
  [TransactionChannel.ANDROID]: 'Android',
  [TransactionChannel.WEB]: 'Web',
};

const CREDIT_ENTRY_TYPE_LABELS: Record<CreditTransactionType, string> = {
  [CreditTransactionType.CREDIT]: 'Credit added',
  [CreditTransactionType.DEBIT]: 'Credit used',
};

const CREDIT_SOURCE_LABELS: Record<CreditSource, string> = {
  [CreditSource.PURCHASE]: 'Purchase',
  [CreditSource.BONUS]: 'Bonus',
  [CreditSource.REFERRAL]: 'Referral',
  [CreditSource.LIKE_USAGE]: 'Like sent',
  [CreditSource.ADMIN]: 'Support adjustment',
  [CreditSource.EXPIRED]: 'Expired',
  [CreditSource.SUBSCRIPTION]: 'Subscription',
  [CreditSource.REFUND]: 'Refund clawback',
  [CreditSource.CHARGEBACK]: 'Chargeback clawback',
  [CreditSource.DISPUTE_REVERSAL]: 'Dispute reversal',
};

const CONSENT_CHANNEL_LABELS: Record<ConsentChannel, string> = {
  [ConsentChannel.PUSH]: 'Push notifications',
  [ConsentChannel.EMAIL]: 'Email',
  [ConsentChannel.SMS]: 'SMS',
  [ConsentChannel.WHATSAPP]: 'WhatsApp',
};

const CONSENT_SOURCE_LABELS: Record<ConsentSource, string> = {
  [ConsentSource.SIGNUP]: 'Account signup',
  [ConsentSource.USER_TOGGLE]: 'In-app settings toggle',
  [ConsentSource.UNSUBSCRIBE_LINK]: 'Unsubscribe link',
  [ConsentSource.ADMIN_OVERRIDE]: 'Support update',
};

const LEGAL_DOCUMENT_LABELS: Record<LegalDocumentType, string> = {
  [LegalDocumentType.TERMS_OF_SERVICE]: 'Terms of Service',
  [LegalDocumentType.PRIVACY_POLICY]: 'Privacy Policy',
  [LegalDocumentType.CANCELLATION_POLICY]: 'Cancellation Policy',
};

const LEGAL_CONTEXT_LABELS: Record<LegalConsentContext, string> = {
  [LegalConsentContext.SIGNUP]: 'Account signup',
  [LegalConsentContext.SIGNIN_REACCEPTANCE]: 'Sign-in re-acceptance',
  [LegalConsentContext.IN_APP_REACCEPTANCE]: 'In-app re-acceptance',
};

const INTENT_TYPE_LABELS: Record<IntentType, string> = {
  [IntentType.RELATIONSHIP]: 'Long-term relationship',
  [IntentType.CASUAL]: 'Casual',
  [IntentType.OPEN]: 'Open to possibilities',
};

const LIKE_STATUS_LABELS: Record<LikeStatus, string> = {
  [LikeStatus.PENDING]: 'Pending',
  [LikeStatus.MATCHED]: 'Matched',
  [LikeStatus.VOIDED]: 'Voided',
  [LikeStatus.WITHDRAWN]: 'Withdrawn',
  [LikeStatus.DELETED]: 'Deleted',
};

const MATCH_STATUS_LABELS: Record<MatchStatus, string> = {
  [MatchStatus.ACTIVE]: 'Active',
  [MatchStatus.UNMATCHED]: 'Unmatched',
  [MatchStatus.BLOCKED]: 'Blocked',
};

const NOTIFICATION_TYPE_LABELS: Record<NotificationType, string> = {
  [NotificationType.WELCOME]: 'Welcome',
  [NotificationType.LIKE_SENT]: 'Like sent',
  [NotificationType.LIKE_RECEIVED]: 'Like received',
  [NotificationType.LIKE_RECEIVED_WITH_HINT]: 'Like received with hint',
  [NotificationType.NEW_MATCH]: 'New match',
  [NotificationType.NEW_MESSAGE]: 'New message',
  [NotificationType.CREDIT_UPDATE]: 'Credit update',
  [NotificationType.CREDITS_PURCHASED]: 'Credits purchased',
  [NotificationType.SYSTEM_ALERT]: 'System alert',
  [NotificationType.BUNDLE_EXPIRY_WARNING]: 'Bundle expiry warning',
  [NotificationType.LIKES_EXPIRED]: 'Likes expired',
  [NotificationType.IDENTITY_ADDED]: 'Identity added',
  [NotificationType.IDENTITY_REMOVED]: 'Identity removed',
  [NotificationType.CREDITS_USED]: 'Credits used',
  [NotificationType.DEVICE_ADDED]: 'Device added',
  [NotificationType.LIKE_WITHDRAWN]: 'Like withdrawn',
  [NotificationType.PAYMENT_COMPLETED]: 'Payment completed',
  [NotificationType.PAYMENT_REFUNDED]: 'Payment refunded',
  [NotificationType.PAYMENT_DISPUTED]: 'Payment disputed',
  [NotificationType.PAYMENT_DISPUTE_RESOLVED]: 'Payment dispute resolved',
  [NotificationType.ACCOUNT_DISPUTE_HOLD]: 'Account hold notice',
  [NotificationType.MATCH_ENDED_NEUTRAL]: 'Match update',
  [NotificationType.DSAR_EXPORT_READY]: 'Personal data export ready',
  [NotificationType.LEGAL_POLICY_UPDATE]: 'Legal policy update',
};

const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategory, string> = {
  [NotificationCategory.SOCIAL]: 'Social',
  [NotificationCategory.SECURITY]: 'Security',
  [NotificationCategory.BILLING]: 'Billing',
  [NotificationCategory.REMINDER]: 'Reminder',
  [NotificationCategory.MARKETING]: 'Marketing',
  [NotificationCategory.SYSTEM]: 'System',
  [NotificationCategory.SUPPORT]: 'Support',
};

/** Currencies whose smallest unit equals the major unit (no decimal places). */
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

/** Currencies whose smallest unit is 1/1000 of the major unit (3 decimal places). */
const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'IQD',
  'JOD',
  'KWD',
  'LYD',
  'OMR',
  'TND',
]);

/**
 * Explicit allowlist of safe, user-facing keys permitted in `audit_logs.json` `details`.
 * Using an allowlist instead of a denylist prevents newly added internal fields
 * (e.g. `adminEmail`, `adminSub`, `adminEmailHash`, `publicValueHash`, `requestId`, `*Id`)
 * from ever leaking into DSAR archives as the audit schema evolves.
 */
const ALLOWED_AUDIT_DETAIL_KEYS = new Set([
  'acknowledgedAt',
  'amount',
  'appVersion',
  'cancelledAt',
  'channel',
  'consentDeltas',
  'consentGranted',
  'consents',
  'context',
  'countryCode',
  'creditsGranted',
  'currency',
  'currencyCode',
  'discountAmount',
  'documentType',
  'effectiveAt',
  'environment',
  'gateway',
  'hasMaskedIdentityHint',
  'identityType',
  'ipAddress',
  'isNewUser',
  'maskedValue',
  'metadata',
  'method',
  'newPeriodEnd',
  'notifyRecipientAnonymously',
  'originalAmount',
  'platform',
  'productId',
  'reason',
  'requiredAmount',
  'requiresReacceptance',
  'revokedCount',
  'source',
  'storePlatform',
  'targetIdentityType',
  'type',
  'updatedCategories',
  'updatedFields',
  'usageType',
  'userAgent',
  'version',
]);

/** Raw profile source row passed from worker extraction after decryption. */
export interface RawDsarUserProfileInput {
  countryCode: string | null;
  createdAt: Date | string;
  profile: {
    firstName: string;
    lastName: string | null;
    dateOfBirth: Date | string | null;
    gender: GenderType | null;
    createdAt: Date | string;
    updatedAt: Date | string;
  } | null;
}

/** Raw decrypted identity row passed from worker extraction. */
export interface RawDsarIdentityInput {
  type: IdentityType;
  identifier: string | null;
  platformId: string | null;
  isVerified: boolean;
  verifiedAt: Date | string | null;
  createdAt: Date | string;
}

/** Raw auth credential row from Prisma. */
export interface RawDsarAuthCredentialInput {
  type: AuthCredentialType;
  valueMasked: string | null;
  isPrimary: boolean;
  createdAt: Date | string;
}

/** Raw device row from Prisma. */
export interface RawDsarDeviceInput {
  platform: DevicePlatform;
  deviceId: string | null;
  appVersion: string | null;
  isActive: boolean;
  createdAt: Date | string;
}

/** Raw subscription row from Prisma. */
export interface RawDsarSubscriptionInput {
  plan: { name: string };
  status: SubscriptionStatus;
  storePlatform: StorePlatform;
  currentPeriodStart: Date | string;
  currentPeriodEnd: Date | string;
  autoRenewing: boolean;
  pricePaid: Prisma.Decimal | number | string | null;
  currencyCode: string | null;
  countryCode: string | null;
  cancelledAt: Date | string | null;
  expiresAt: Date | string;
  createdAt: Date | string;
}

/** Raw payment order row from Prisma. */
export interface RawDsarPaymentOrderInput {
  plan: { name: string };
  amount: number;
  originalAmount: number | null;
  discountAmount: number | null;
  currency: string;
  gateway: PaymentGateway;
  status: PaymentOrderStatus;
  gatewayOrderId: string;
  createdAt: Date | string;
}

/** Raw transaction row from Prisma. */
export interface RawDsarTransactionInput {
  gateway: PaymentGateway;
  gatewayTransactionId: string;
  type: TransactionType;
  status: TransactionStatus;
  channel: TransactionChannel | null;
  productId: string;
  creditsGranted: number | null;
  amount: Prisma.Decimal | number | string | null;
  currency: string | null;
  occurredAt: Date | string;
  createdAt: Date | string;
}

/** Raw credit ledger row from Prisma. */
export interface RawDsarCreditLedgerInput {
  amount: number;
  transactionType: CreditTransactionType;
  source: CreditSource;
  expiresAt: Date | string | null;
  createdAt: Date | string;
}

/** Raw notification row from Prisma. */
export interface RawDsarNotificationInput {
  type: string;
  category: string;
  title: string;
  body: string;
  link: string | null;
  isRead: boolean;
  readAt: Date | string | null;
  createdAt: Date | string;
}

/** Raw consent ledger row from Prisma. */
export interface RawDsarConsentLedgerInput {
  channel: ConsentChannel;
  consentGranted: boolean;
  source: ConsentSource;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date | string;
}

/** Raw notification preference row from Prisma. */
export interface RawDsarNotificationPreferenceInput {
  pushEnabled: boolean;
  whatsappEnabled: boolean;
  smsEnabled: boolean;
  emailEnabled: boolean;
  updatedAt: Date | string;
}

/** Raw legal consent row from Prisma. */
export interface RawDsarLegalConsentInput {
  documentType: LegalDocumentType;
  version: string;
  context: LegalConsentContext;
  platform: DevicePlatform;
  ipAddress: string | null;
  userAgent: string | null;
  acceptedAt: Date | string;
}

/** Raw sent like row from Prisma. */
export interface RawDsarLikeInput {
  intent: IntentType;
  status: LikeStatus;
  label: string | null;
  createdAt: Date | string;
  expiresAt: Date | string | null;
}

/** Raw match row from Prisma. */
export interface RawDsarMatchInput {
  status: MatchStatus;
  matchedAt: Date | string;
  updatedAt: Date | string;
}

/** Raw block row from Prisma. */
export interface RawDsarBlockInput {
  createdAt: Date | string;
}

/** Raw chat room export shape returned by `ChatsService.exportChatHistory`. */
export interface RawDsarChatRoomInput {
  roomId: string;
  createdAt: string;
  messages: Array<{
    id: string;
    isSender: boolean;
    content: string;
    sentAt: string;
    readAt: string | null;
  }>;
}

/**
 * Pure mapper transforming internal database, Supabase, and BigQuery records
 * into sanitized, human-readable DSAR export DTOs.
 */
export class DsarExportMapper {
  /**
   * Maps user account metadata and decrypted profile fields for `profile.json`.
   */
  static toProfileExport(
    user: RawDsarUserProfileInput | null,
  ): DsarProfileExportDto | null {
    if (!user) {
      return null;
    }

    return {
      countryCode: user.countryCode,
      accountCreatedAt: toRequiredIsoString(user.createdAt),
      profile: user.profile
        ? {
            firstName: user.profile.firstName,
            lastName: user.profile.lastName,
            dateOfBirth: toIsoString(user.profile.dateOfBirth),
            gender: user.profile.gender
              ? humanizeEnum(user.profile.gender, GENDER_LABELS)
              : null,
            createdAt: toRequiredIsoString(user.profile.createdAt),
            updatedAt: toRequiredIsoString(user.profile.updatedAt),
          }
        : null,
    };
  }

  /**
   * Maps decrypted identities and masked auth credentials for `identities.json`.
   */
  static toIdentitiesExport(
    identities: RawDsarIdentityInput[],
    credentials: RawDsarAuthCredentialInput[],
  ): DsarIdentitiesExportDto {
    return {
      identities: identities.map((identity) => ({
        channel: humanizeEnum(identity.type, IDENTITY_TYPE_LABELS),
        identifier: identity.identifier,
        externalAccountId: identity.platformId,
        verified: identity.isVerified,
        verifiedAt: toIsoString(identity.verifiedAt),
        linkedAt: toRequiredIsoString(identity.createdAt),
      })),
      loginMethods: credentials.map((credential) => ({
        method: humanizeEnum(credential.type, AUTH_CREDENTIAL_TYPE_LABELS),
        maskedValue: credential.valueMasked,
        primaryLoginMethod: credential.isPrimary,
        createdAt: toRequiredIsoString(credential.createdAt),
      })),
    };
  }

  /**
   * Maps registered devices for `devices.json`, stripping internal row IDs.
   */
  static toDevicesExport(devices: RawDsarDeviceInput[]): DsarDeviceExportDto[] {
    return devices.map((device) => ({
      platform: humanizeEnum(device.platform, DEVICE_PLATFORM_LABELS),
      deviceIdentifier: device.deviceId,
      appVersion: device.appVersion,
      active: device.isActive,
      registeredAt: toRequiredIsoString(device.createdAt),
    }));
  }

  /**
   * Maps user subscriptions for `subscriptions.json`, stripping internal IDs and plan slugs.
   */
  static toSubscriptionsExport(
    subscriptions: RawDsarSubscriptionInput[],
  ): DsarSubscriptionExportDto[] {
    return subscriptions.map((sub) => ({
      planName: sub.plan.name,
      status: humanizeEnum(sub.status, SUBSCRIPTION_STATUS_LABELS),
      store: humanizeEnum(sub.storePlatform, STORE_PLATFORM_LABELS),
      currentPeriodStart: toRequiredIsoString(sub.currentPeriodStart),
      currentPeriodEnd: toRequiredIsoString(sub.currentPeriodEnd),
      autoRenewing: sub.autoRenewing,
      pricePaid: toDecimalNumber(sub.pricePaid),
      currency: sub.currencyCode,
      countryCode: sub.countryCode,
      cancelledAt: toIsoString(sub.cancelledAt),
      expiresAt: toRequiredIsoString(sub.expiresAt),
      purchasedAt: toRequiredIsoString(sub.createdAt),
    }));
  }

  /**
   * Maps payment orders (converting minor units to major units) and gateway
   * transactions for `orders_and_transactions.json`.
   */
  static toOrdersAndTransactionsExport(
    paymentOrders: RawDsarPaymentOrderInput[],
    transactions: RawDsarTransactionInput[],
  ): DsarOrdersAndTransactionsExportDto {
    return {
      paymentOrders: paymentOrders.map((order) => ({
        planName: order.plan.name,
        amount: toMajorCurrencyAmount(order.amount, order.currency) ?? 0,
        originalAmount: toMajorCurrencyAmount(
          order.originalAmount,
          order.currency,
        ),
        discountAmount: toMajorCurrencyAmount(
          order.discountAmount,
          order.currency,
        ),
        currency: order.currency,
        gateway: humanizeEnum(order.gateway, PAYMENT_GATEWAY_LABELS),
        status: humanizeEnum(order.status, PAYMENT_ORDER_STATUS_LABELS),
        orderReference: order.gatewayOrderId,
        orderedAt: toRequiredIsoString(order.createdAt),
      })),
      transactions: transactions.map((tx) => ({
        gateway: humanizeEnum(tx.gateway, PAYMENT_GATEWAY_LABELS),
        transactionReference: tx.gatewayTransactionId,
        type: humanizeEnum(tx.type, TRANSACTION_TYPE_LABELS),
        status: humanizeEnum(tx.status, TRANSACTION_STATUS_LABELS),
        channel: tx.channel
          ? humanizeEnum(tx.channel, TRANSACTION_CHANNEL_LABELS)
          : null,
        productCode: tx.productId,
        creditsGranted: tx.creditsGranted,
        amount: toDecimalNumber(tx.amount),
        currency: tx.currency,
        occurredAt: toRequiredIsoString(tx.occurredAt),
        recordedAt: toRequiredIsoString(tx.createdAt),
      })),
    };
  }

  /**
   * Maps credit ledger rows for `credits_ledger.json`, stripping row IDs and internal `referenceId`s.
   */
  static toCreditLedgerExport(
    entries: RawDsarCreditLedgerInput[],
  ): DsarCreditLedgerExportDto[] {
    return entries.map((entry) => ({
      amount: entry.amount,
      entryType: humanizeEnum(entry.transactionType, CREDIT_ENTRY_TYPE_LABELS),
      source: humanizeEnum(entry.source, CREDIT_SOURCE_LABELS),
      expiresAt: toIsoString(entry.expiresAt),
      recordedAt: toRequiredIsoString(entry.createdAt),
    }));
  }

  /**
   * Maps notification inbox items for `notifications.json`, omitting internal IDs, actions, and priorities.
   */
  static toNotificationsExport(
    notifications: RawDsarNotificationInput[],
  ): DsarNotificationExportDto[] {
    return notifications.map((notification) => ({
      type: humanizeDynamicEnum(notification.type, NOTIFICATION_TYPE_LABELS),
      category: humanizeDynamicEnum(
        notification.category,
        NOTIFICATION_CATEGORY_LABELS,
      ),
      title: notification.title,
      body: notification.body,
      link: notification.link,
      read: notification.isRead,
      readAt: toIsoString(notification.readAt),
      sentAt: toRequiredIsoString(notification.createdAt),
    }));
  }

  /**
   * Maps consent history and current notification preferences for `consents_and_preferences.json`.
   */
  static toConsentsAndPreferencesExport(
    consents: RawDsarConsentLedgerInput[],
    preferences: RawDsarNotificationPreferenceInput | null,
  ): DsarConsentsAndPreferencesExportDto {
    return {
      consentHistory: consents.map((consent) => ({
        channel: humanizeEnum(consent.channel, CONSENT_CHANNEL_LABELS),
        granted: consent.consentGranted,
        method: humanizeEnum(consent.source, CONSENT_SOURCE_LABELS),
        ipAddress: consent.ipAddress,
        userAgent: consent.userAgent,
        recordedAt: toRequiredIsoString(consent.createdAt),
      })),
      currentPreferences: preferences
        ? {
            push: preferences.pushEnabled,
            whatsapp: preferences.whatsappEnabled,
            sms: preferences.smsEnabled,
            email: preferences.emailEnabled,
            lastUpdatedAt: toRequiredIsoString(preferences.updatedAt),
          }
        : null,
    };
  }

  /**
   * Maps legal agreement acceptances for `legal_agreements_history.json`.
   */
  static toLegalConsentsExport(
    legalConsents: RawDsarLegalConsentInput[],
  ): DsarLegalConsentExportDto[] {
    return legalConsents.map((consent) => ({
      document: humanizeEnum(consent.documentType, LEGAL_DOCUMENT_LABELS),
      version: consent.version,
      context: humanizeEnum(consent.context, LEGAL_CONTEXT_LABELS),
      platform: humanizeEnum(consent.platform, DEVICE_PLATFORM_LABELS),
      ipAddress: consent.ipAddress,
      userAgent: consent.userAgent,
      acceptedAt: toRequiredIsoString(consent.acceptedAt),
    }));
  }

  /**
   * Maps sent likes, matches, and blocks for `interactions.json` without internal IDs or counterpart PII.
   */
  static toInteractionsExport(
    likes: RawDsarLikeInput[],
    matches: RawDsarMatchInput[],
    blocks: RawDsarBlockInput[],
  ): DsarInteractionsExportDto {
    return {
      likesSent: likes.map((like) => ({
        intent: humanizeEnum(like.intent, INTENT_TYPE_LABELS),
        status: humanizeEnum(like.status, LIKE_STATUS_LABELS),
        label: like.label,
        sentAt: toRequiredIsoString(like.createdAt),
        expiresAt: toIsoString(like.expiresAt),
      })),
      matches: matches.map((match) => ({
        status: humanizeEnum(match.status, MATCH_STATUS_LABELS),
        matchedAt: toRequiredIsoString(match.matchedAt),
        lastUpdatedAt: toRequiredIsoString(match.updatedAt),
        counterpart: 'Counterpart User (identity redacted)',
      })),
      blocks: blocks.map((block) => ({
        blockedAt: toRequiredIsoString(block.createdAt),
        status: 'Blocked',
      })),
    };
  }

  /**
   * Maps a decrypted chat room into a sequential, ID-free `chats/conversation_<n>.json` payload.
   */
  static toChatRoomExport(
    room: RawDsarChatRoomInput,
    conversationNumber: number,
  ): DsarChatRoomExportDto {
    return {
      conversationNumber,
      startedAt: toRequiredIsoString(room.createdAt),
      messages: room.messages.map((message) => ({
        sender: message.isSender ? 'You' : 'Counterpart',
        content: message.content,
        sentAt: toRequiredIsoString(message.sentAt),
        readAt: toIsoString(message.readAt),
      })),
    };
  }

  /**
   * Maps BigQuery audit log rows for `audit_logs.json`, stripping `message_id`,
   * internal Pub/Sub trace `attributes`, and internal `userId` / `*Id` fields.
   */
  static toAuditLogsExport(
    rows: Array<Record<string, unknown>>,
  ): DsarAuditLogExportDto[] {
    return rows.map((row) => {
      const parsedData = parseAuditPayload(row.data);
      const rawEventType =
        extractStringField(parsedData, 'eventType') ??
        extractStringField(parsedData, 'actionType') ??
        extractStringField(row, 'actionType') ??
        extractStringField(row, 'eventType') ??
        extractStringFromAttributes(row.attributes, 'actionType') ??
        extractStringFromAttributes(row.attributes, 'eventType') ??
        'account.activity';

      const sanitizedDetails = sanitizeAuditValue(parsedData);
      const details =
        isPlainRecord(sanitizedDetails) &&
        Object.keys(sanitizedDetails).length > 0
          ? sanitizedDetails
          : null;

      return {
        eventType: formatCodeLabel(rawEventType),
        occurredAt: normalizeBigQueryTimestamp(row.publish_time),
        details,
      };
    });
  }

  /**
   * Builds the archive `manifest.json` without exposing internal `userId`.
   */
  static toManifestExport(params: {
    exportId: string;
    generatedAt: Date;
    expiresAt: Date;
    isEncrypted: boolean;
    files: string[];
  }): DsarManifestExportDto {
    return {
      exportReference: params.exportId,
      generatedAt: params.generatedAt.toISOString(),
      expiresAt: params.expiresAt.toISOString(),
      archiveFormat: params.isEncrypted
        ? 'Password-Protected ZIP Archive (AES-256)'
        : 'Standard ZIP Archive',
      legalBasis:
        'GDPR Article 15 (Right of Access), GDPR Article 20 (Data Portability), CCPA § 1798.110',
      contact: 'privacy@breathaway.app',
      files: params.files,
    };
  }
}

function humanizeEnum<T extends string>(
  value: T,
  labels: Record<T, string>,
): string {
  return labels[value] ?? formatCodeLabel(value);
}

function humanizeDynamicEnum(
  value: string,
  labels: Record<string, string>,
): string {
  return labels[value] ?? formatCodeLabel(value);
}

function formatCodeLabel(code: string): string {
  const words = code
    .trim()
    .split(/[._\s-]+/)
    .filter(Boolean);

  if (words.length === 0) {
    return code;
  }

  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toRequiredIsoString(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function toMajorCurrencyAmount(
  minorUnits: number | null | undefined,
  currency?: string | null,
): number | null {
  if (minorUnits === null || minorUnits === undefined) {
    return null;
  }

  const normalizedCurrency = currency?.trim().toUpperCase();
  if (normalizedCurrency && ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency)) {
    return minorUnits;
  }
  if (normalizedCurrency && THREE_DECIMAL_CURRENCIES.has(normalizedCurrency)) {
    return Number((minorUnits / 1000).toFixed(3));
  }

  return Number((minorUnits / 100).toFixed(2));
}

function toDecimalNumber(
  value: Prisma.Decimal | number | string | null | undefined,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'number') {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? null : parsed;
  }

  return Number(value.toString());
}

function parseAuditPayload(raw: unknown): Record<string, unknown> | null {
  if (isPlainRecord(raw)) {
    return raw;
  }

  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  return null;
}

function normalizeBigQueryTimestamp(raw: unknown): string | null {
  if (!raw) {
    return null;
  }

  if (raw instanceof Date) {
    return toIsoString(raw);
  }

  if (typeof raw === 'string') {
    return toIsoString(raw);
  }

  if (isPlainRecord(raw) && typeof raw.value === 'string') {
    return toIsoString(raw.value);
  }

  return null;
}

function extractStringField(
  record: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  if (!record) {
    return null;
  }

  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function extractStringFromAttributes(
  rawAttributes: unknown,
  key: string,
): string | null {
  const parsed = parseAuditPayload(rawAttributes);
  return extractStringField(parsed, key);
}

function sanitizeAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeAuditValue(item))
      .filter(
        (item) =>
          item !== undefined &&
          !(isPlainRecord(item) && Object.keys(item).length === 0),
      );
  }

  if (isPlainRecord(value)) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (!ALLOWED_AUDIT_DETAIL_KEYS.has(key)) {
        continue;
      }

      const sanitizedEntry = sanitizeAuditValue(entryValue);
      if (sanitizedEntry === undefined) {
        continue;
      }

      if (
        isPlainRecord(sanitizedEntry) &&
        Object.keys(sanitizedEntry).length === 0
      ) {
        continue;
      }

      sanitized[key] = sanitizedEntry;
    }
    return sanitized;
  }

  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
