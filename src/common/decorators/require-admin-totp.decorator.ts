import { applyDecorators, HttpStatus, SetMetadata } from '@nestjs/common';
import { ApiHeader, ApiResponse } from '@nestjs/swagger';

export const ADMIN_TOTP_METADATA_KEY = 'admin_totp_requirement';
export const ADMIN_TOTP_HEADER = 'x-admin-totp';
export const ADMIN_STEPUP_HEADER = 'x-admin-stepup-token';

export type AdminTotpMode = 'action' | 'session';

export interface AdminTotpMetadata {
  mode: AdminTotpMode;
}

/**
 * Enforces TOTP step-up verification on an `AdminOidcAuthGuard`-protected controller or route.
 *
 * - `'action'` (default): Requires a fresh single-use 6-digit TOTP (or backup code) via `x-admin-totp`.
 * - `'session'`: Accepts either a valid short-lived step-up token via `x-admin-stepup-token`
 *   or a fresh `x-admin-totp` code.
 */
export const RequireAdminTotp = (mode: AdminTotpMode = 'action') => {
  const headers = [
    ApiHeader({
      name: ADMIN_TOTP_HEADER,
      required: mode === 'action',
      description:
        mode === 'action'
          ? 'Single-use 6-digit TOTP code or one-time backup recovery code required for this operation.'
          : 'Single-use 6-digit TOTP code or backup recovery code (optional when x-admin-stepup-token is supplied).',
    }),
  ];

  if (mode === 'session') {
    headers.push(
      ApiHeader({
        name: ADMIN_STEPUP_HEADER,
        required: false,
        description:
          'Short-lived step-up session token issued by POST /api/v1/admin/security/step-up.',
      }),
    );
  }

  return applyDecorators(
    SetMetadata(ADMIN_TOTP_METADATA_KEY, { mode } satisfies AdminTotpMetadata),
    ...headers,
    ApiResponse({
      status: HttpStatus.FORBIDDEN,
      description:
        'TOTP enrollment, step-up session, or fresh TOTP verification required.',
    }),
  );
};
