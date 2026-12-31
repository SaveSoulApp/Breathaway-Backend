import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

import { AdminUserIdentity } from '@modules/admin/guards/admin-oidc-auth.guard';

export interface AdminAuthenticatedRequest extends Request {
  adminUser?: AdminUserIdentity;
}

export interface AdminIdentifierRequest {
  resolvedAdminUser?: { id?: string };
  adminUser?: { sub?: string };
}

/**
 * Resolves a consistent administrator identifier across OIDC + TOTP step-up requests.
 *
 * Prefers the persisted `AdminUser.id` ULID attached by `AdminTotpService`, falling
 * back to the authenticated GCP admin email, OIDC `sub`, or `'system'`.
 */
export function resolveAdminIdentifier(
  request: AdminIdentifierRequest,
  adminEmail?: string,
): string {
  return (
    request.resolvedAdminUser?.id ??
    adminEmail ??
    request.adminUser?.sub ??
    'system'
  );
}

/**
 * Extracts the authenticated GCP administrator's email address from the request context.
 *
 * Populated by `AdminOidcAuthGuard` into `request.adminUser.email`.
 */
export const CurrentAdminEmail = createParamDecorator(
  (data: unknown, ctx: ExecutionContext): string | undefined => {
    const request = ctx.switchToHttp().getRequest<AdminAuthenticatedRequest>();

    return request.adminUser?.email;
  },
);
