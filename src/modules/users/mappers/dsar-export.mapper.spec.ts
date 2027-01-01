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

import { DsarExportMapper } from './dsar-export.mapper';

const FORBIDDEN_INTERNAL_KEYS = new Set([
  'id',
  'userId',
  'referenceId',
  'roomId',
  'message_id',
  'originRequestId',
  'traceContext',
  'slug',
  'action',
  'priority',
  'isSender',
]);

function collectObjectKeys(
  value: unknown,
  keys: Set<string> = new Set(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeys(item, keys);
    }
    return keys;
  }

  if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      keys.add(key);
      collectObjectKeys(entry, keys);
    }
  }

  return keys;
}

describe('DsarExportMapper', () => {
  it('should map user and profile while stripping internal IDs and humanizing gender', () => {
    // Arrange
    const rawUser = {
      countryCode: 'IN',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      profile: {
        firstName: 'Alice',
        lastName: 'Smith',
        dateOfBirth: new Date('1995-05-15T00:00:00.000Z'),
        gender: GenderType.NONBINARY,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    };

    // Act
    const result = DsarExportMapper.toProfileExport(rawUser);

    // Assert
    expect(result).toEqual({
      countryCode: 'IN',
      accountCreatedAt: '2026-01-01T00:00:00.000Z',
      profile: {
        firstName: 'Alice',
        lastName: 'Smith',
        dateOfBirth: '1995-05-15T00:00:00.000Z',
        gender: 'Non-binary',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    });
    expect(DsarExportMapper.toProfileExport(null)).toBeNull();
    for (const key of collectObjectKeys(result)) {
      expect(FORBIDDEN_INTERNAL_KEYS.has(key)).toBe(false);
    }
  });

  it('should map identities and login methods with humanized labels', () => {
    // Arrange
    const identities = [
      {
        type: IdentityType.TWITTER,
        identifier: '@alice',
        platformId: 'tw-123',
        isVerified: true,
        verifiedAt: new Date('2026-01-01T01:00:00.000Z'),
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const credentials = [
      {
        type: AuthCredentialType.PHONE,
        valueMasked: '+91••••9999',
        isPrimary: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];

    // Act
    const result = DsarExportMapper.toIdentitiesExport(identities, credentials);

    // Assert
    expect(result).toEqual({
      identities: [
        {
          channel: 'X (Twitter)',
          identifier: '@alice',
          externalAccountId: 'tw-123',
          verified: true,
          verifiedAt: '2026-01-01T01:00:00.000Z',
          linkedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      loginMethods: [
        {
          method: 'Phone number',
          maskedValue: '+91••••9999',
          primaryLoginMethod: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
  });

  it('should map devices and subscriptions with humanized platform, status, and store labels', () => {
    // Arrange
    const devices = [
      {
        platform: DevicePlatform.IOS,
        deviceId: 'device-uuid-1',
        appVersion: '1.2.0',
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const subscriptions = [
      {
        plan: { name: 'Premium Monthly' },
        status: SubscriptionStatus.GRACE_PERIOD,
        storePlatform: StorePlatform.APPLE,
        currentPeriodStart: new Date('2026-01-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-02-01T00:00:00.000Z'),
        autoRenewing: true,
        pricePaid: new Prisma.Decimal('499.00'),
        currencyCode: 'INR',
        countryCode: 'IN',
        cancelledAt: null,
        expiresAt: new Date('2026-02-01T00:00:00.000Z'),
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];

    // Act
    const mappedDevices = DsarExportMapper.toDevicesExport(devices);
    const mappedSubs = DsarExportMapper.toSubscriptionsExport(subscriptions);

    // Assert
    expect(mappedDevices).toEqual([
      {
        platform: 'iOS',
        deviceIdentifier: 'device-uuid-1',
        appVersion: '1.2.0',
        active: true,
        registeredAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(mappedSubs).toEqual([
      {
        planName: 'Premium Monthly',
        status: 'Grace period',
        store: 'Apple App Store',
        currentPeriodStart: '2026-01-01T00:00:00.000Z',
        currentPeriodEnd: '2026-02-01T00:00:00.000Z',
        autoRenewing: true,
        pricePaid: 499,
        currency: 'INR',
        countryCode: 'IN',
        cancelledAt: null,
        expiresAt: '2026-02-01T00:00:00.000Z',
        purchasedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('should normalize payment order amounts to major units and map transactions', () => {
    // Arrange
    const orders = [
      {
        plan: { name: 'Like Pack (10)' },
        amount: 29900,
        originalAmount: 39900,
        discountAmount: 10000,
        currency: 'INR',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PAID,
        gatewayOrderId: 'order_Nx123',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];
    const transactions = [
      {
        gateway: PaymentGateway.REVENUECAT,
        gatewayTransactionId: 'rc_tx_456',
        type: TransactionType.PURCHASE,
        status: TransactionStatus.COMPLETED,
        channel: TransactionChannel.IOS,
        productId: 'likes_10',
        creditsGranted: 10,
        amount: new Prisma.Decimal('299.50'),
        currency: 'INR',
        occurredAt: new Date('2026-01-01T00:00:05.000Z'),
        createdAt: new Date('2026-01-01T00:00:06.000Z'),
      },
    ];

    // Act
    const result = DsarExportMapper.toOrdersAndTransactionsExport(
      orders,
      transactions,
    );

    // Assert
    expect(result).toEqual({
      paymentOrders: [
        {
          planName: 'Like Pack (10)',
          amount: 299,
          originalAmount: 399,
          discountAmount: 100,
          currency: 'INR',
          gateway: 'Razorpay',
          status: 'Paid',
          orderReference: 'order_Nx123',
          orderedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      transactions: [
        {
          gateway: 'RevenueCat',
          transactionReference: 'rc_tx_456',
          type: 'Purchase',
          status: 'Completed',
          channel: 'iOS',
          productCode: 'likes_10',
          creditsGranted: 10,
          amount: 299.5,
          currency: 'INR',
          occurredAt: '2026-01-01T00:00:05.000Z',
          recordedAt: '2026-01-01T00:00:06.000Z',
        },
      ],
    });
  });

  it('should map credit ledger, notifications, consents, legal agreements, and interactions cleanly', () => {
    // Arrange & Act
    const credits = DsarExportMapper.toCreditLedgerExport([
      {
        amount: -1,
        transactionType: CreditTransactionType.DEBIT,
        source: CreditSource.LIKE_USAGE,
        expiresAt: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ]);
    const notifications = DsarExportMapper.toNotificationsExport([
      {
        type: 'NEW_MATCH',
        category: 'SOCIAL',
        title: 'You matched!',
        body: 'Start chatting now.',
        link: null,
        isRead: false,
        readAt: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        type: 'CUSTOM_PROMO_EVENT',
        category: 'UNKNOWN_CATEGORY',
        title: 'Promo',
        body: 'Check this out',
        link: '/promo',
        isRead: true,
        readAt: new Date('2026-01-03T00:00:00.000Z'),
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ]);
    const consents = DsarExportMapper.toConsentsAndPreferencesExport(
      [
        {
          channel: ConsentChannel.PUSH,
          consentGranted: false,
          source: ConsentSource.USER_TOGGLE,
          ipAddress: '143.13.112.14',
          userAgent: 'node',
          createdAt: new Date('2026-12-26T09:55:02.209Z'),
        },
      ],
      {
        pushEnabled: false,
        whatsappEnabled: true,
        smsEnabled: true,
        emailEnabled: true,
        updatedAt: new Date('2026-12-26T09:55:02.201Z'),
      },
    );
    const legal = DsarExportMapper.toLegalConsentsExport([
      {
        documentType: LegalDocumentType.TERMS_OF_SERVICE,
        version: '2.0',
        context: LegalConsentContext.IN_APP_REACCEPTANCE,
        platform: DevicePlatform.ANDROID,
        ipAddress: '143.13.112.14',
        userAgent: 'BreathAway/1.0',
        acceptedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    const interactions = DsarExportMapper.toInteractionsExport(
      [
        {
          intent: IntentType.RELATIONSHIP,
          status: LikeStatus.PENDING,
          label: 'Coffee',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          expiresAt: null,
        },
      ],
      [
        {
          status: MatchStatus.ACTIVE,
          matchedAt: new Date('2026-01-02T00:00:00.000Z'),
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ],
      [{ createdAt: new Date('2026-01-03T00:00:00.000Z') }],
    );

    // Assert
    expect(credits).toEqual([
      {
        amount: -1,
        entryType: 'Credit used',
        source: 'Like sent',
        expiresAt: null,
        recordedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(notifications[0]).toEqual({
      type: 'New match',
      category: 'Social',
      title: 'You matched!',
      body: 'Start chatting now.',
      link: null,
      read: false,
      readAt: null,
      sentAt: '2026-01-02T00:00:00.000Z',
    });
    expect(notifications[1].type).toBe('Custom Promo Event');
    expect(notifications[1].category).toBe('Unknown Category');
    expect(consents).toEqual({
      consentHistory: [
        {
          channel: 'Push notifications',
          granted: false,
          method: 'In-app settings toggle',
          ipAddress: '143.13.112.14',
          userAgent: 'node',
          recordedAt: '2026-12-26T09:55:02.209Z',
        },
      ],
      currentPreferences: {
        push: false,
        whatsapp: true,
        sms: true,
        email: true,
        lastUpdatedAt: '2026-12-26T09:55:02.201Z',
      },
    });
    expect(legal).toEqual([
      {
        document: 'Terms of Service',
        version: '2.0',
        context: 'In-app re-acceptance',
        platform: 'Android',
        ipAddress: '143.13.112.14',
        userAgent: 'BreathAway/1.0',
        acceptedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(interactions).toEqual({
      likesSent: [
        {
          intent: 'Long-term relationship',
          status: 'Pending',
          label: 'Coffee',
          sentAt: '2026-01-01T00:00:00.000Z',
          expiresAt: null,
        },
      ],
      matches: [
        {
          status: 'Active',
          matchedAt: '2026-01-02T00:00:00.000Z',
          lastUpdatedAt: '2026-01-02T00:00:00.000Z',
          counterpart: 'Counterpart User (identity redacted)',
        },
      ],
      blocks: [
        {
          blockedAt: '2026-01-03T00:00:00.000Z',
          status: 'Blocked',
        },
      ],
    });

    for (const key of collectObjectKeys([
      credits,
      notifications,
      consents,
      legal,
      interactions,
    ])) {
      expect(FORBIDDEN_INTERNAL_KEYS.has(key)).toBe(false);
    }
  });

  it('should map chat rooms, audit logs, and manifest without internal IDs or trace headers', () => {
    // Arrange
    const chat = DsarExportMapper.toChatRoomExport(
      {
        roomId: 'room-internal-ulid',
        createdAt: '2026-01-02T09:55:00.000Z',
        messages: [
          {
            id: 'msg-internal-1',
            isSender: true,
            content: 'Hi!',
            sentAt: '2026-01-02T10:00:00.000Z',
            readAt: null,
          },
          {
            id: 'msg-internal-2',
            isSender: false,
            content: 'Hello!',
            sentAt: '2026-01-02T10:01:00.000Z',
            readAt: '2026-01-02T10:02:00.000Z',
          },
        ],
      },
      1,
    );

    const auditLogs = DsarExportMapper.toAuditLogsExport([
      {
        message_id: 'pubsub-msg-999',
        publish_time: { value: '2026-01-05T12:00:00.000Z' },
        data: JSON.stringify({
          userId: 'user-ulid-1',
          resourceId: 'res-ulid-1',
          eventType: 'user.login',
          platform: 'IOS',
          metadata: {
            targetUserId: 'user-ulid-2',
            adminEmail: 'admin@breathaway.app',
            adminSub: 'google-oauth-sub-1',
            adminEmailHash: 'deadbeef',
            publicValueHash: 'cafebabe',
            requestId: 'req-internal-1',
            unlistedInternalField: 'should-be-stripped',
            countryCode: 'IN',
            consents: [{ type: 'PRIVACY_POLICY', version: '1.0.0' }],
          },
        }),
        attributes: JSON.stringify({
          originRequestId: 'req-123',
          traceContext: 'trace-abc',
        }),
      },
    ]);

    const manifest = DsarExportMapper.toManifestExport({
      exportId: 'exp-123',
      generatedAt: new Date('2026-01-06T00:00:00.000Z'),
      expiresAt: new Date('2026-01-13T00:00:00.000Z'),
      isEncrypted: true,
      files: ['manifest.json', 'chats/conversation_1.json'],
    });

    // Assert
    expect(chat).toEqual({
      conversationNumber: 1,
      startedAt: '2026-01-02T09:55:00.000Z',
      messages: [
        {
          sender: 'You',
          content: 'Hi!',
          sentAt: '2026-01-02T10:00:00.000Z',
          readAt: null,
        },
        {
          sender: 'Counterpart',
          content: 'Hello!',
          sentAt: '2026-01-02T10:01:00.000Z',
          readAt: '2026-01-02T10:02:00.000Z',
        },
      ],
    });
    expect(auditLogs).toEqual([
      {
        eventType: 'User Login',
        occurredAt: '2026-01-05T12:00:00.000Z',
        details: {
          platform: 'IOS',
          metadata: {
            countryCode: 'IN',
            consents: [{ type: 'PRIVACY_POLICY', version: '1.0.0' }],
          },
        },
      },
    ]);
    expect(manifest).toEqual({
      exportReference: 'exp-123',
      generatedAt: '2026-01-06T00:00:00.000Z',
      expiresAt: '2026-01-13T00:00:00.000Z',
      archiveFormat: 'Password-Protected ZIP Archive (AES-256)',
      legalBasis:
        'GDPR Article 15 (Right of Access), GDPR Article 20 (Data Portability), CCPA § 1798.110',
      contact: 'privacy@breathaway.app',
      files: ['manifest.json', 'chats/conversation_1.json'],
    });

    for (const key of collectObjectKeys([chat, auditLogs, manifest])) {
      expect(FORBIDDEN_INTERNAL_KEYS.has(key)).toBe(false);
    }
  });

  it('should scale zero-decimal and three-decimal currencies properly for payment orders', () => {
    // Arrange
    const orders = [
      {
        plan: { name: 'Like Pack (10)' },
        amount: 1500,
        originalAmount: 2000,
        discountAmount: 500,
        currency: 'JPY',
        gateway: PaymentGateway.RAZORPAY,
        status: PaymentOrderStatus.PAID,
        gatewayOrderId: 'order_jpy_1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        plan: { name: 'Like Pack (10)' },
        amount: 2500,
        originalAmount: null,
        discountAmount: null,
        currency: 'KWD',
        gateway: PaymentGateway.CASHFREE,
        status: PaymentOrderStatus.PAID,
        gatewayOrderId: 'order_kwd_1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ];

    // Act
    const result = DsarExportMapper.toOrdersAndTransactionsExport(orders, []);

    // Assert
    expect(result.paymentOrders[0]).toMatchObject({
      amount: 1500,
      originalAmount: 2000,
      discountAmount: 500,
      currency: 'JPY',
    });
    expect(result.paymentOrders[1]).toMatchObject({
      amount: 2.5,
      originalAmount: null,
      discountAmount: null,
      currency: 'KWD',
    });
  });

  it('should prefer attributes.actionType over attributes.eventType and handle invalid timestamps safely', () => {
    // Arrange
    const auditLogs = DsarExportMapper.toAuditLogsExport([
      {
        message_id: 'pubsub-msg-1000',
        publish_time: 'not-a-valid-date',
        data: JSON.stringify({
          userId: 'user-ulid-1',
          metadata: { reason: 'User initiated export', internalSecret: 'x' },
        }),
        attributes: JSON.stringify({
          actionType: 'dsar.export.requested',
          eventType: 'system.audit.log',
        }),
      },
    ]);
    const chat = DsarExportMapper.toChatRoomExport(
      {
        roomId: 'room-1',
        createdAt: '2026-01-02T09:55:00.000Z',
        messages: [
          {
            id: 'msg-1',
            isSender: true,
            content: 'Hello',
            sentAt: '2026-01-02T10:00:00.000Z',
            readAt: 'invalid-date',
          },
        ],
      },
      1,
    );

    // Assert
    expect(auditLogs).toEqual([
      {
        eventType: 'Dsar Export Requested',
        occurredAt: null,
        details: { metadata: { reason: 'User initiated export' } },
      },
    ]);
    expect(chat.messages[0].readAt).toBeNull();
  });

  it('should map refund, chargeback, dispute, and reversal enum statuses to readable labels', () => {
    const ordersAndTx = DsarExportMapper.toOrdersAndTransactionsExport(
      [
        {
          plan: { name: 'Like Pack (5)' },
          amount: 5000,
          originalAmount: null,
          discountAmount: null,
          currency: 'USD',
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.DISPUTED,
          gatewayOrderId: 'cs_disp_1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          plan: { name: 'Like Pack (5)' },
          amount: 5000,
          originalAmount: null,
          discountAmount: null,
          currency: 'USD',
          gateway: PaymentGateway.STRIPE,
          status: PaymentOrderStatus.CHARGED_BACK,
          gatewayOrderId: 'cs_cb_1',
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ],
      [
        {
          gateway: PaymentGateway.STRIPE,
          gatewayTransactionId: 'dp_1',
          type: TransactionType.CHARGEBACK,
          status: TransactionStatus.COMPLETED,
          channel: TransactionChannel.WEB,
          productId: 'plan_1',
          creditsGranted: 0,
          amount: new Prisma.Decimal(50),
          currency: 'USD',
          occurredAt: new Date('2026-01-02T00:00:00.000Z'),
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ],
    );

    const credits = DsarExportMapper.toCreditLedgerExport([
      {
        transactionType: CreditTransactionType.DEBIT,
        amount: 4,
        source: CreditSource.CHARGEBACK,
        expiresAt: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        transactionType: CreditTransactionType.CREDIT,
        amount: 4,
        source: CreditSource.DISPUTE_REVERSAL,
        expiresAt: null,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    ]);

    expect(ordersAndTx.paymentOrders.map((o) => o.status)).toEqual([
      'Disputed',
      'Charged back',
    ]);
    expect(ordersAndTx.transactions[0].type).toBe('Chargeback');
    expect(credits.map((e) => e.source)).toEqual([
      'Chargeback clawback',
      'Dispute reversal',
    ]);
  });
});
