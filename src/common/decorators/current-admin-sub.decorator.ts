import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { AdminAuthenticatedRequest } from './current-admin-email.decorator';

/**
 * Extracts the authenticated GCP administrator's immutable Google OIDC `sub` claim.
 *
 * Populated by `AdminOidcAuthGuard` into `request.adminUser.sub`.
 */
export const CurrentAdminSub = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | undefined => {
    const request = ctx.switchToHttp().getRequest<AdminAuthenticatedRequest>();

    return request.adminUser?.sub;
  },
);
