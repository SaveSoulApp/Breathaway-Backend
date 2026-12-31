import { LikeStatus, Prisma } from '@prisma/client';

export interface AccountTeardownOptions {
  userId: string;
  userIdentityIds: string[];
  primaryPhoneHash: Prisma.Bytes | null;
  now: Date;
  /** Whether to also stamp `userPhoneHash` onto historical `Transaction` records. */
  stampTransactionPhoneHash?: boolean;
}

/**
 * Atomically soft-deletes a user's operational state inside an active Prisma transaction:
 * marks the user deleted, revokes sessions/credentials/devices, dissolves matches and
 * outbound/inbound likes, preserves or prunes blocks, and detaches identities into a
 * reclaimable soft-deleted state.
 */
export async function teardownSoftDeletedUserAccount(
  tx: Prisma.TransactionClient,
  options: AccountTeardownOptions,
): Promise<void> {
  const {
    userId,
    userIdentityIds,
    primaryPhoneHash,
    now,
    stampTransactionPhoneHash = false,
  } = options;

  // 1. Soft delete the user
  await tx.user.update({
    where: { id: userId },
    data: { deletedAt: now },
  });

  // 2. Detach and soft-delete identities so phone/email credentials can be reclaimed
  if (userIdentityIds.length > 0) {
    await tx.identity.updateMany({
      where: { id: { in: userIdentityIds } },
      data: {
        userId: null,
        isVerified: false,
        deletedAt: now,
      },
    });
  }

  // 3. Soft delete auth credentials
  await tx.authCredential.updateMany({
    where: { userId, deletedAt: null },
    data: { deletedAt: now },
  });

  // 4. Revoke all active user sessions
  await tx.userSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });

  // 5. Deactivate all devices
  await tx.device.updateMany({
    where: { userId, isActive: true },
    data: { isActive: false },
  });

  // 6. Dissolve active matches and void counterpart likes
  const matches = await tx.match.findMany({
    where: {
      OR: [{ userOneId: userId }, { userTwoId: userId }],
    },
    select: {
      id: true,
      likeOneId: true,
      likeTwoId: true,
      userOneId: true,
      userTwoId: true,
    },
  });

  if (matches.length > 0) {
    const counterpartLikeIds = matches.map((m) =>
      m.userOneId === userId ? m.likeTwoId : m.likeOneId,
    );

    await tx.like.updateMany({
      where: { id: { in: counterpartLikeIds } },
      data: { status: LikeStatus.VOIDED },
    });

    await tx.match.deleteMany({
      where: {
        id: { in: matches.map((m) => m.id) },
      },
    });
  }

  // 7. Soft-delete outbound likes and void inbound pending likes
  await tx.like.updateMany({
    where: { senderUserId: userId },
    data: {
      status: LikeStatus.DELETED,
      deletedAt: now,
    },
  });

  if (userIdentityIds.length > 0) {
    await tx.like.updateMany({
      where: {
        targetIdentityId: { in: userIdentityIds },
        status: LikeStatus.PENDING,
      },
      data: { status: LikeStatus.VOIDED },
    });
  }

  // 8. Optionally preserve phone hash on financial records
  if (stampTransactionPhoneHash && primaryPhoneHash) {
    await tx.transaction.updateMany({
      where: { userId, userPhoneHash: null },
      data: { userPhoneHash: primaryPhoneHash },
    });
    if (typeof tx.paymentOrder?.updateMany === 'function') {
      await tx.paymentOrder.updateMany({
        where: { userId, userPhoneHash: null },
        data: { userPhoneHash: primaryPhoneHash },
      });
    }
  }

  // 9. Preserve phone-hashed blocks; purge phone-less orphan blocks
  if (primaryPhoneHash) {
    await tx.block.updateMany({
      where: { blockedUserId: userId },
      data: {
        blockedPhoneHash: primaryPhoneHash,
        blockedUserId: null,
      },
    });
  } else {
    await tx.block.deleteMany({
      where: { blockedUserId: userId },
    });
  }
}
