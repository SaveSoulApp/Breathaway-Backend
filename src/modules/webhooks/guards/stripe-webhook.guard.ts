import {
  CanActivate,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import Stripe from 'stripe';

import { StripeGateway } from '@modules/payments/gateways/stripe/stripe.gateway';

/**
 * Validates inbound Stripe webhook requests using `stripe.webhooks.constructEvent`.
 *
 * Stripe signs each webhook delivery and attaches the signature in the
 * `stripe-signature` header (`t=<unix_ts>,v1=<hmac_hex>`).
 *
 * Verification is computed over the **raw request body bytes** using
 * `STRIPE_WEBHOOK_SECRET`, with constant-time comparison and Stripe's default
 * 300-second replay tolerance window.
 */
@Injectable()
export class StripeWebhookGuard implements CanActivate {
  constructor(private readonly stripeGateway: StripeGateway) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const signatureHeader = request.headers['stripe-signature'];

    if (!signatureHeader) {
      throw new UnauthorizedException('Missing stripe-signature header');
    }

    const receivedSig = Array.isArray(signatureHeader)
      ? signatureHeader[0]
      : signatureHeader;

    if (!receivedSig) {
      throw new UnauthorizedException('Missing stripe-signature header value');
    }

    const rawBodyBuffer = (request as Request & { rawBody?: Buffer }).rawBody;
    const rawBody =
      rawBodyBuffer ??
      (typeof request.body === 'string'
        ? Buffer.from(request.body, 'utf8')
        : undefined);

    if (!rawBody) {
      throw new InternalServerErrorException(
        'Raw body buffering is required for Stripe webhook signature verification',
      );
    }

    try {
      this.stripeGateway.constructWebhookEvent(rawBody, receivedSig);
      return true;
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
        throw new UnauthorizedException('Invalid Stripe webhook signature');
      }
      throw error;
    }
  }
}
