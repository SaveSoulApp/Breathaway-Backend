import { UserStatus } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';

import {
  AccountBannedException,
  AccountSuspendedException,
} from '../application/exceptions';

export interface RestrictableUserState {
  status?: UserStatus;
  suspendedUntil?: Date | null;
}

/**
 * Verifies that a user account is neither permanently banned nor under an
 * active suspension window. Suspensions whose `suspendedUntil` timestamp has
 * elapsed are permitted to proceed.
 *
 * @param user - User status snapshot containing `status` and optional `suspendedUntil`.
 * @throws {AccountBannedException} When `user.status === UserStatus.BANNED`.
 * @throws {AccountSuspendedException} When `user.status === UserStatus.SUSPENDED` and not yet expired.
 */
export function assertUserStatusActive(user: RestrictableUserState): void {
  if (user.status === UserStatus.BANNED) {
    throw new AccountBannedException();
  }

  if (
    user.status === UserStatus.SUSPENDED &&
    (!user.suspendedUntil ||
      user.suspendedUntil.getTime() > DateUtil.now().getTime())
  ) {
    throw new AccountSuspendedException();
  }
}
