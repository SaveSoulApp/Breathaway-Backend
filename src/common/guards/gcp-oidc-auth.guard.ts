import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { OAuth2Client, TokenPayload } from 'google-auth-library';

import { isProductionEnvironment } from '@common/utils/env.utils';
import { serializeError } from '@common/utils/error.utils';
import { ContextualLogger, LoggerService } from '@core/logger';

/**
 * Authenticates service-to-service requests within GCP using OpenID Connect (OIDC) tokens.
 *
 * Validates Google-signed Bearer tokens to secure endpoints meant to be invoked
 * by internal GCP services like Cloud Scheduler or Cloud Pub/Sub.
 *
 * Enforces strict cryptographic and identity checks to prevent "confused deputy" attacks:
 * 1. Cryptographic signature verified against Google's public JWKS.
 * 2. Issuer claim (`iss`) strictly verified against `accounts.google.com`.
 * 3. Audience claim (`aud`) verified against configured `GCP_OIDC_AUDIENCE`.
 * 4. Caller identity (`email`) verified to belong to the authorized GCP project (`@${GCP_PROJECT_ID}.iam.gserviceaccount.com`).
 */
@Injectable()
export class GcpOidcAuthGuard implements CanActivate {
  private readonly oAuth2Client = new OAuth2Client();
  private readonly logger: ContextualLogger;

  constructor(
    loggerService: LoggerService,
    private readonly configService: ConfigService,
  ) {
    this.logger = loggerService.forContext(GcpOidcAuthGuard.name);
  }

  /**
   * Verifies the OIDC token from the Authorization header using Google's public JWKS.
   *
   * Ensures the token is signed by Google, intended for this specific service
   * audience, and issued to an authorized service account.
   *
   * @returns `true` if the OIDC token is valid and matches the configured audience and project.
   * @throws {UnauthorizedException} When the token is missing, invalid, or caller is unauthorized.
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      this.logger.warn('Missing or invalid Authorization header format', {
        step: 'authenticate',
      });
      throw new UnauthorizedException('Invalid or missing Bearer token');
    }

    const token = authHeader.split(' ')[1];

    // GCP_OIDC_AUDIENCE should be configured in your environment (e.g. Cloud Run URL).
    // Can be a single URL or comma-separated list of authorized audiences (e.g. backend and maintenance services).
    const audienceConfig = this.configService.get<string>('GCP_OIDC_AUDIENCE');

    if (!audienceConfig) {
      this.logger.error('GCP_OIDC_AUDIENCE environment variable is not set', {
        step: 'authenticate',
      });
      throw new UnauthorizedException('Server configuration error');
    }

    const allowedAudiences = audienceConfig
      .split(',')
      .map((aud) => aud.trim())
      .filter(Boolean);

    const audienceParam =
      allowedAudiences.length === 1 ? allowedAudiences[0] : allowedAudiences;

    try {
      // 1. Fetch and cache Google's public JWKS to verify token signature and expiry
      const loginTicket = await this.oAuth2Client.verifyIdToken({
        idToken: token,
        audience: audienceParam,
      });

      const payload = loginTicket.getPayload();

      if (!payload) {
        throw new Error('No payload returned from verifyIdToken');
      }

      // 2. Strictly verify the issuer is Google accounts
      if (
        payload.iss !== 'https://accounts.google.com' &&
        payload.iss !== 'accounts.google.com'
      ) {
        throw new Error(
          `Invalid issuer: expected accounts.google.com, received ${payload.iss}`,
        );
      }

      // 3. Explicitly verify audience claim matches expected service URL (prevents cross-service replay)
      if (!allowedAudiences.includes(payload.aud)) {
        throw new Error(
          `Invalid audience: expected one of [${allowedAudiences.join(', ')}], received ${payload.aud}`,
        );
      }

      // 4. Verify email claim is present and verified by Google
      if (!payload.email_verified) {
        throw new Error('OIDC token email is not verified by Google');
      }

      if (!payload.email) {
        throw new Error('Missing email claim in OIDC token payload');
      }

      // 5. Prevent Confused Deputy attacks: ensure caller service account belongs to our GCP project
      const expectedProjectId =
        this.configService.get<string>('GCP_PROJECT_ID');

      if (!expectedProjectId) {
        throw new Error(
          'OIDC caller verification failed: GCP_PROJECT_ID is not configured.',
        );
      }

      const normalizedEmail = payload.email.toLowerCase();
      const expectedDomain =
        `@${expectedProjectId}.iam.gserviceaccount.com`.toLowerCase();
      if (!normalizedEmail.endsWith(expectedDomain)) {
        throw new Error(
          `Confused deputy rejected: service account ${payload.email} does not belong to project ${expectedProjectId}`,
        );
      }

      const allowedServiceAccountsRaw = this.configService.get<string>(
        'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS',
      );
      if (
        allowedServiceAccountsRaw !== undefined &&
        allowedServiceAccountsRaw !== ''
      ) {
        const allowedServiceAccounts = allowedServiceAccountsRaw
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (allowedServiceAccounts.length === 0) {
          throw new Error(
            'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS is configured but contains no valid service account emails',
          );
        }
        if (!allowedServiceAccounts.includes(normalizedEmail)) {
          throw new Error(
            `Service account ${payload.email} is not in GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS`,
          );
        }
      } else if (isProductionEnvironment(this.configService)) {
        this.logger.warn(
          'GCP_OIDC_ALLOWED_SERVICE_ACCOUNTS is not configured in production; falling back to project-wide service account check',
          {
            step: 'authenticate',
            email: payload.email,
          },
        );
      }

      // Attach the payload to the request for downstream audit logging if needed
      (request as Request & { oidcPayload?: TokenPayload }).oidcPayload =
        payload;

      return true;
    } catch (error: unknown) {
      this.logger.error('OIDC verification failed', {
        step: 'authenticate',
        err: serializeError(error),
      });
      throw new UnauthorizedException('Invalid OIDC token');
    }
  }
}
