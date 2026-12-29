import {
  ExecutionContext,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import Stripe from 'stripe';

import { StripeGateway } from '@modules/payments/gateways/stripe/stripe.gateway';

import { StripeWebhookGuard } from '../../guards/stripe-webhook.guard';

describe('StripeWebhookGuard', () => {
  let guard: StripeWebhookGuard;
  let stripeGateway: jest.Mocked<Pick<StripeGateway, 'constructWebhookEvent'>>;

  beforeEach(() => {
    stripeGateway = {
      constructWebhookEvent: jest.fn(),
    };
    guard = new StripeWebhookGuard(stripeGateway as unknown as StripeGateway);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const createMockContext = (
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
    rawBody?: Buffer,
  ): ExecutionContext => {
    const request = {
      headers,
      body,
      rawBody,
    };

    return {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: jest.fn(),
        getNext: jest.fn(),
      }),
      getClass: jest.fn(),
      getHandler: jest.fn(),
    } as unknown as ExecutionContext;
  };

  it('should return true when Stripe signature verification succeeds', () => {
    // Arrange
    const rawBody = Buffer.from(
      JSON.stringify({ id: 'evt_123', type: 'checkout.session.completed' }),
      'utf8',
    );
    stripeGateway.constructWebhookEvent.mockReturnValueOnce({} as any);
    const context = createMockContext(
      { 'stripe-signature': 't=1767000000,v1=valid_sig' },
      {},
      rawBody,
    );

    // Act
    const result = guard.canActivate(context);

    // Assert
    expect(result).toBe(true);
    expect(stripeGateway.constructWebhookEvent).toHaveBeenCalledWith(
      rawBody,
      't=1767000000,v1=valid_sig',
    );
  });

  it('should throw UnauthorizedException when stripe-signature header is missing', () => {
    const context = createMockContext({}, {});

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('should throw InternalServerErrorException when rawBody is missing', () => {
    const context = createMockContext(
      { 'stripe-signature': 't=1767000000,v1=valid_sig' },
      {},
    );

    expect(() => guard.canActivate(context)).toThrow(
      InternalServerErrorException,
    );
  });

  it('should throw UnauthorizedException when Stripe signature verification fails', () => {
    // Arrange
    const rawBody = Buffer.from('{}', 'utf8');
    const signatureHeader = 't=1767000000,v1=bad_sig';
    stripeGateway.constructWebhookEvent.mockImplementationOnce(() => {
      throw new Stripe.errors.StripeSignatureVerificationError(
        signatureHeader,
        rawBody,
        {
          message: 'No signatures found matching the expected signature',
        },
      );
    });
    const context = createMockContext(
      { 'stripe-signature': signatureHeader },
      {},
      rawBody,
    );

    // Act & Assert
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('should rethrow unexpected non-signature errors rather than masking them as UnauthorizedException', () => {
    // Arrange
    const rawBody = Buffer.from('{}', 'utf8');
    const unexpectedError = new TypeError('Unexpected buffer failure');
    stripeGateway.constructWebhookEvent.mockImplementationOnce(() => {
      throw unexpectedError;
    });
    const context = createMockContext(
      { 'stripe-signature': 't=1767000000,v1=sig' },
      {},
      rawBody,
    );

    // Act & Assert
    expect(() => guard.canActivate(context)).toThrow(unexpectedError);
  });

  it('should rethrow InternalServerErrorException when webhook secret is missing', () => {
    const rawBody = Buffer.from('{}', 'utf8');
    stripeGateway.constructWebhookEvent.mockImplementationOnce(() => {
      throw new InternalServerErrorException(
        'STRIPE_WEBHOOK_SECRET configuration is empty',
      );
    });
    const context = createMockContext(
      { 'stripe-signature': 't=1767000000,v1=sig' },
      {},
      rawBody,
    );

    expect(() => guard.canActivate(context)).toThrow(
      InternalServerErrorException,
    );
  });
});
