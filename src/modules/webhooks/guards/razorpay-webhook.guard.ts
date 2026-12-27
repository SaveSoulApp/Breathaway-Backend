import { createHmac, timingSafeEqual } from 'crypto';

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';

/**
 * Validates inbound Razorpay webhook requests using HMAC-SHA256 signature verification.
 *
 * Razorpay signs each webhook delivery and attaches the hex-encoded signature in
 * the `X-Razorpay-Signature` header.
 *
 * The signature is computed over the **raw request body bytes** using the
 * webhook secret configured in the Razorpay Dashboard. The guard reads the
 * secret from `ConfigService` (`RAZORPAY_WEBHOOK_SECRET`) — never from
 * `process.env` directly.
 *
 * Comparison uses `timingSafeEqual` to prevent timing-based side-channel attacks.
 *
 * ## How it works
 * ```
 * expectedSig = HMAC-SHA256(RAZORPAY_WEBHOOK_SECRET, rawBodyBytes) → hex
 * timingSafeEqual(expectedSig, X-Razorpay-Signature)
 * ```
 *
 * @see https://razorpay.com/docs/webhooks/validate-test/
 */
@Injectable()
export class RazorpayWebhookGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();

    const signatureHeader = request.headers['x-razorpay-signature'];

    if (!signatureHeader) {
      throw new UnauthorizedException('Missing X-Razorpay-Signature header');
    }

    const receivedSig = Array.isArray(signatureHeader)
      ? signatureHeader[0]
      : signatureHeader;

    if (!receivedSig) {
      throw new UnauthorizedException(
        'Missing X-Razorpay-Signature header value',
      );
    }

    const secret = this.configService
      .getOrThrow<string>('RAZORPAY_WEBHOOK_SECRET')
      .trim();
    if (!secret) {
      throw new InternalServerErrorException(
        'RAZORPAY_WEBHOOK_SECRET configuration is empty',
      );
    }

    // Require raw body bytes (global rawBody middleware in main.ts)
    const rawBodyBuffer = (request as Request & { rawBody?: Buffer }).rawBody;
    const rawBody =
      rawBodyBuffer ??
      (typeof request.body === 'string'
        ? Buffer.from(request.body, 'utf8')
        : undefined);

    if (!rawBody) {
      throw new InternalServerErrorException(
        'Raw body buffering is required for Razorpay webhook signature verification',
      );
    }

    const computedSig = createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    const computedBuf = Buffer.from(computedSig, 'utf8');
    const receivedBuf = Buffer.from(receivedSig, 'utf8');

    if (
      computedBuf.length !== receivedBuf.length ||
      !timingSafeEqual(computedBuf, receivedBuf)
    ) {
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }

    return true;
  }
}
