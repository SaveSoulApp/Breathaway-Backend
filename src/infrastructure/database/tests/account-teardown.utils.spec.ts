import { LikeStatus } from '@prisma/client';

import { DateUtil } from '@common/utils/date.utils';

import { teardownSoftDeletedUserAccount } from '../account-teardown.utils';
import { createPrismaMock, MockPrismaService } from './mocks/prisma.mock';

describe('account-teardown.utils', () => {
  let tx: MockPrismaService;

  beforeEach(() => {
    tx = createPrismaMock();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('cascades soft-deletion across user, identities, credentials, sessions, devices, matches, likes, transactions, and phone-hashed blocks', async () => {
    // Arrange
    const userId = 'user-1';
    const userIdentityIds = ['id-1', 'id-2'];
    const primaryPhoneHash = Buffer.from('phone-hash-32bytes');
    const now = DateUtil.parse('2026-12-28T10:00:00.000Z');

    tx.match.findMany.mockResolvedValue([
      {
        id: 'match-1',
        likeOneId: 'like-from-user',
        likeTwoId: 'like-from-partner-a',
        userOneId: userId,
        userTwoId: 'partner-a',
      } as never,
      {
        id: 'match-2',
        likeOneId: 'like-from-partner-b',
        likeTwoId: 'like-from-user-2',
        userOneId: 'partner-b',
        userTwoId: userId,
      } as never,
    ]);

    // Act
    await teardownSoftDeletedUserAccount(tx as never, {
      userId,
      userIdentityIds,
      primaryPhoneHash,
      now,
      stampTransactionPhoneHash: true,
    });

    // Assert
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: userId },
      data: { deletedAt: now },
    });
    expect(tx.identity.updateMany).toHaveBeenCalledWith({
      where: { id: { in: userIdentityIds } },
      data: { userId: null, isVerified: false, deletedAt: now },
    });
    expect(tx.authCredential.updateMany).toHaveBeenCalledWith({
      where: { userId, deletedAt: null },
      data: { deletedAt: now },
    });
    expect(tx.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    expect(tx.device.updateMany).toHaveBeenCalledWith({
      where: { userId, isActive: true },
      data: { isActive: false },
    });
    expect(tx.like.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['like-from-partner-a', 'like-from-partner-b'] } },
      data: { status: LikeStatus.VOIDED },
    });
    expect(tx.match.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['match-1', 'match-2'] } },
    });
    expect(tx.like.updateMany).toHaveBeenCalledWith({
      where: { senderUserId: userId },
      data: { status: LikeStatus.DELETED, deletedAt: now },
    });
    expect(tx.like.updateMany).toHaveBeenCalledWith({
      where: {
        targetIdentityId: { in: userIdentityIds },
        status: LikeStatus.PENDING,
      },
      data: { status: LikeStatus.VOIDED },
    });
    expect(tx.transaction.updateMany).toHaveBeenCalledWith({
      where: { userId, userPhoneHash: null },
      data: { userPhoneHash: primaryPhoneHash },
    });
    expect(tx.block.updateMany).toHaveBeenCalledWith({
      where: { blockedUserId: userId },
      data: { blockedPhoneHash: primaryPhoneHash, blockedUserId: null },
    });
    expect(tx.block.deleteMany).not.toHaveBeenCalled();
  });

  it('skips identity/match/transaction updates and deletes orphan blocks when user has no identities, matches, or phone hash', async () => {
    // Arrange
    const userId = 'user-no-phone';
    const now = DateUtil.parse('2026-12-28T10:00:00.000Z');
    tx.match.findMany.mockResolvedValue([]);

    // Act
    await teardownSoftDeletedUserAccount(tx as never, {
      userId,
      userIdentityIds: [],
      primaryPhoneHash: null,
      now,
      stampTransactionPhoneHash: false,
    });

    // Assert
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: userId },
      data: { deletedAt: now },
    });
    expect(tx.identity.updateMany).not.toHaveBeenCalled();
    expect(tx.match.deleteMany).not.toHaveBeenCalled();
    expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    expect(tx.block.updateMany).not.toHaveBeenCalled();
    expect(tx.block.deleteMany).toHaveBeenCalledWith({
      where: { blockedUserId: userId },
    });
  });

  it('does not stamp transaction phone hash when stampTransactionPhoneHash is false even if primaryPhoneHash is provided', async () => {
    // Arrange
    const userId = 'user-no-stamp';
    const primaryPhoneHash = Buffer.from('phone-hash-32bytes');
    const now = DateUtil.parse('2026-12-28T10:00:00.000Z');
    tx.match.findMany.mockResolvedValue([]);

    // Act
    await teardownSoftDeletedUserAccount(tx as never, {
      userId,
      userIdentityIds: [],
      primaryPhoneHash,
      now,
    });

    // Assert
    expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    expect(tx.block.updateMany).toHaveBeenCalledWith({
      where: { blockedUserId: userId },
      data: { blockedPhoneHash: primaryPhoneHash, blockedUserId: null },
    });
  });
});
