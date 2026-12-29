import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentGateway } from '@prisma/client';
import Stripe from 'stripe';

import { DateUtil } from '@common/utils/date.utils';

import { GatewayOrderCreationException } from '../application/exceptions';
import { GatewayOrderStatus } from '../gateways/payment-gateway.interface';
import { StripeGateway } from '../gateways/stripe/stripe.gateway';

describe('StripeGateway', () => {
  let gateway: StripeGateway;
  let configServiceMock: jest.Mocked<ConfigService>;

  const mockPublishableKey = 'pk_test_123';
  const mockSecretKey = 'sk_test_456';
  const mockWebhookSecret = 'whsec_test_789';

  beforeEach(async () => {
    configServiceMock = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'STRIPE_PUBLISHABLE_KEY') return mockPublishableKey;
        if (key === 'STRIPE_SECRET_KEY') return mockSecretKey;
        if (key === 'STRIPE_WEBHOOK_SECRET') return mockWebhookSecret;
        if (key === 'APP_URL') return 'https://breathaway.app/app/';
        return undefined;
      }),
    } as unknown as jest.Mocked<ConfigService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StripeGateway,
        { provide: ConfigService, useValue: configServiceMock },
      ],
    }).compile();

    gateway = module.get<StripeGateway>(StripeGateway);
  });

  describe('initialization', () => {
    it('should set provider to STRIPE', () => {
      expect(gateway.provider).toBe(PaymentGateway.STRIPE);
    });
  });

  describe('createOrder', () => {
    it('should create an embedded Checkout Session with idempotencyKey and return sdk action', async () => {
      // Arrange
      const client = (gateway as any).client;
      const createSpy = jest
        .spyOn(client.checkout.sessions, 'create')
        .mockResolvedValue({
          id: 'cs_test_123',
          created: 1767000000,
          client_secret: 'cs_test_123_secret_abc',
        } as any);

      // Act
      const result = await gateway.createOrder({
        amount: 39900,
        currency: 'INR',
        receipt: 'rcpt_stripe_123',
        userId: 'user_ulid_123',
        userContact: '+919876543210',
        userName: 'Aarav',
        userEmail: 'aarav@example.com',
        planName: 'Like Pack (10)',
        planDescription: '10 BreathAway credits',
      });

      // Assert
      expect(createSpy).toHaveBeenCalledWith(
        {
          ui_mode: 'embedded_page',
          mode: 'payment',
          client_reference_id: 'rcpt_stripe_123',
          billing_address_collection: 'required',
          customer_email: 'aarav@example.com',
          line_items: [
            {
              price_data: {
                currency: 'inr',
                product_data: {
                  name: 'Like Pack (10)',
                  description: '10 BreathAway credits',
                },
                unit_amount: 39900,
              },
              quantity: 1,
            },
          ],
          metadata: {
            receipt: 'rcpt_stripe_123',
            userId: 'user_ulid_123',
          },
          payment_intent_data: {
            description: '10 BreathAway credits',
            metadata: {
              receipt: 'rcpt_stripe_123',
              userId: 'user_ulid_123',
            },
          },
          return_url:
            'https://breathaway.app/app/pay/return?gateway=stripe&session_id={CHECKOUT_SESSION_ID}',
        },
        {
          idempotencyKey: 'rcpt_stripe_123',
        },
      );

      expect(result).toEqual({
        gatewayOrderId: 'cs_test_123',
        gatewayCreatedAt: DateUtil.parse(1767000000 * 1000),
        action: {
          type: 'sdk',
          keyId: mockPublishableKey,
          gatewayOrderId: 'cs_test_123',
          clientSecret: 'cs_test_123_secret_abc',
          prefill: {
            contact: '+919876543210',
            name: 'Aarav',
          },
        },
      });
    });

    it('should scale zero-decimal currencies like JPY back to whole units', async () => {
      // Arrange
      const client = (gateway as any).client;
      const createSpy = jest
        .spyOn(client.checkout.sessions, 'create')
        .mockResolvedValue({
          id: 'cs_test_jpy',
          created: 1767000000,
          client_secret: 'cs_test_jpy_secret',
        } as any);

      // Act
      await gateway.createOrder({
        amount: 50000, // 500 JPY * 100 from pricing.utils
        currency: 'JPY',
        receipt: 'rcpt_jpy_1',
      });

      // Assert
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({
                currency: 'jpy',
                unit_amount: 500,
              }),
            }),
          ],
        }),
        { idempotencyKey: 'rcpt_jpy_1' },
      );
    });

    it('should keep UGX as two-decimal per Stripe special-case currency rules', async () => {
      const client = (gateway as any).client;
      const createSpy = jest
        .spyOn(client.checkout.sessions, 'create')
        .mockResolvedValue({
          id: 'cs_test_ugx',
          created: 1767000000,
          client_secret: 'cs_test_ugx_secret',
        } as any);

      await gateway.createOrder({
        amount: 500, // 5 UGX * 100
        currency: 'UGX',
        receipt: 'rcpt_ugx_1',
      });

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({
                currency: 'ugx',
                unit_amount: 500,
              }),
            }),
          ],
        }),
        { idempotencyKey: 'rcpt_ugx_1' },
      );
    });

    it('should scale three-decimal currencies like KWD to thousandths', async () => {
      const client = (gateway as any).client;
      const createSpy = jest
        .spyOn(client.checkout.sessions, 'create')
        .mockResolvedValue({
          id: 'cs_test_kwd',
          created: 1767000000,
          client_secret: 'cs_test_kwd_secret',
        } as any);

      await gateway.createOrder({
        amount: 512, // 5.12 KWD * 100
        currency: 'KWD',
        receipt: 'rcpt_kwd_1',
      });

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({
                currency: 'kwd',
                unit_amount: 5120,
              }),
            }),
          ],
        }),
        { idempotencyKey: 'rcpt_kwd_1' },
      );
    });

    it('should throw GatewayOrderCreationException when Stripe credentials are missing', async () => {
      // Arrange
      const unconfiguredConfig = {
        get: jest.fn().mockReturnValue(undefined),
      } as unknown as jest.Mocked<ConfigService>;

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          StripeGateway,
          { provide: ConfigService, useValue: unconfiguredConfig },
        ],
      }).compile();

      const unconfiguredGateway = module.get<StripeGateway>(StripeGateway);

      // Act & Assert
      await expect(
        unconfiguredGateway.createOrder({
          amount: 1000,
          currency: 'USD',
          receipt: 'rcpt_unconf',
        }),
      ).rejects.toThrow(GatewayOrderCreationException);
    });

    it('should wrap Stripe API errors in GatewayOrderCreationException', async () => {
      // Arrange
      const client = (gateway as any).client;
      jest
        .spyOn(client.checkout.sessions, 'create')
        .mockRejectedValueOnce(new Error('Invalid currency'));

      // Act & Assert
      await expect(
        gateway.createOrder({
          amount: 1000,
          currency: 'USD',
          receipt: 'rcpt_err',
        }),
      ).rejects.toThrow(GatewayOrderCreationException);
    });
  });

  describe('fetchOrderStatus', () => {
    it('should return CAPTURED when payment_status is paid', async () => {
      const client = (gateway as any).client;
      jest.spyOn(client.checkout.sessions, 'retrieve').mockResolvedValueOnce({
        id: 'cs_test_123',
        payment_status: 'paid',
        status: 'complete',
      } as any);

      const status = await gateway.fetchOrderStatus('cs_test_123');
      expect(status).toBe(GatewayOrderStatus.CAPTURED);
    });

    it('should return CANCELLED when session status is expired', async () => {
      const client = (gateway as any).client;
      jest.spyOn(client.checkout.sessions, 'retrieve').mockResolvedValueOnce({
        id: 'cs_test_123',
        payment_status: 'unpaid',
        status: 'expired',
      } as any);

      const status = await gateway.fetchOrderStatus('cs_test_123');
      expect(status).toBe(GatewayOrderStatus.CANCELLED);
    });

    it('should return PENDING when session is open or retrieval fails', async () => {
      const client = (gateway as any).client;
      jest
        .spyOn(client.checkout.sessions, 'retrieve')
        .mockRejectedValueOnce(new Error('Network error'));

      const status = await gateway.fetchOrderStatus('cs_test_123');
      expect(status).toBe(GatewayOrderStatus.PENDING);
    });
  });

  describe('fetchCapturedPaymentId', () => {
    it('should return payment_intent string when session is paid', async () => {
      const client = (gateway as any).client;
      jest.spyOn(client.checkout.sessions, 'retrieve').mockResolvedValueOnce({
        id: 'cs_test_123',
        payment_status: 'paid',
        payment_intent: 'pi_test_999',
      } as any);

      const paymentId = await gateway.fetchCapturedPaymentId('cs_test_123');
      expect(paymentId).toBe('pi_test_999');
    });

    it('should return null when session is not paid', async () => {
      const client = (gateway as any).client;
      jest.spyOn(client.checkout.sessions, 'retrieve').mockResolvedValueOnce({
        id: 'cs_test_123',
        payment_status: 'unpaid',
        payment_intent: null,
      } as any);

      const paymentId = await gateway.fetchCapturedPaymentId('cs_test_123');
      expect(paymentId).toBeNull();
    });
  });

  describe('verifySignature', () => {
    it('should return false because Stripe uses server-side session verification', () => {
      expect(
        gateway.verifySignature({
          gatewayOrderId: 'cs_test_123',
          gatewayPaymentId: 'pi_test_123',
          signature: 'unused',
        }),
      ).toBe(false);
    });
  });

  describe('fetchOrderSummary', () => {
    it('should fetch status and capturedPaymentId in a single retrieve call', async () => {
      const client = (gateway as any).client;
      const retrieveSpy = jest
        .spyOn(client.checkout.sessions, 'retrieve')
        .mockResolvedValueOnce({
          id: 'cs_test_123',
          payment_status: 'paid',
          status: 'complete',
          payment_intent: 'pi_single_call_123',
        } as any);

      const summary = await gateway.fetchOrderSummary('cs_test_123');

      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      expect(summary).toEqual({
        status: GatewayOrderStatus.CAPTURED,
        capturedPaymentId: 'pi_single_call_123',
      });
    });
  });

  describe('constructWebhookEvent', () => {
    it('should verify webhooks via Stripe.webhooks.constructEvent even when STRIPE_SECRET_KEY is unset', async () => {
      const webhookOnlyConfig = {
        get: jest.fn().mockImplementation((key: string) => {
          if (key === 'STRIPE_WEBHOOK_SECRET') return mockWebhookSecret;
          return undefined;
        }),
      } as unknown as jest.Mocked<ConfigService>;

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          StripeGateway,
          { provide: ConfigService, useValue: webhookOnlyConfig },
        ],
      }).compile();
      const webhookOnlyGateway = module.get<StripeGateway>(StripeGateway);

      const mockEvent = { id: 'evt_123', type: 'checkout.session.completed' };
      const spy = jest
        .spyOn(Stripe.webhooks, 'constructEvent')
        .mockReturnValueOnce(mockEvent as any);

      const rawBody = Buffer.from('{}', 'utf8');
      const result = webhookOnlyGateway.constructWebhookEvent(
        rawBody,
        't=1,v1=abc',
      );

      expect(spy).toHaveBeenCalledWith(
        rawBody,
        't=1,v1=abc',
        mockWebhookSecret,
      );
      expect(result).toBe(mockEvent);
    });
  });
});
