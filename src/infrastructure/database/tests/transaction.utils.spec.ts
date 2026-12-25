import {
  createPrismaMock,
  MockPrismaService,
} from '../tests/mocks/prisma.mock';
import {
  enqueuePostCommit,
  runInTransactionWithPostCommit,
} from '../transaction.utils';

describe('transaction.utils', () => {
  let prisma: MockPrismaService;

  beforeEach(() => {
    prisma = createPrismaMock();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('executes post-commit callbacks only after $transaction resolves', async () => {
    // Arrange
    const callOrder: string[] = [];
    const mockTx = {} as never;
    prisma.$transaction.mockImplementation(async (cb: any) => {
      const result = await cb(mockTx);
      callOrder.push('committed');
      return result;
    });

    // Act
    const result = await runInTransactionWithPostCommit(
      prisma as never,
      async (tx) => {
        enqueuePostCommit(tx, () => callOrder.push('post_commit_1'));
        enqueuePostCommit(tx, () => callOrder.push('post_commit_2'));
        callOrder.push('in_tx');
        return 'ok';
      },
    );

    // Assert
    expect(result).toBe('ok');
    expect(callOrder).toEqual([
      'in_tx',
      'committed',
      'post_commit_1',
      'post_commit_2',
    ]);
  });

  it('discards queued post-commit callbacks when $transaction rejects', async () => {
    // Arrange
    const postCommitSpy = jest.fn();
    const mockTx = {} as never;
    prisma.$transaction.mockImplementation(async (cb: any) => {
      await cb(mockTx);
      throw new Error('Serialization failure on commit');
    });

    // Act & Assert
    await expect(
      runInTransactionWithPostCommit(prisma as never, async (tx) => {
        enqueuePostCommit(tx, postCommitSpy);
        return 'uncommitted';
      }),
    ).rejects.toThrow('Serialization failure on commit');
    expect(postCommitSpy).not.toHaveBeenCalled();
  });

  it('executes callback immediately when client is outside a managed transaction', () => {
    // Arrange
    const immediateSpy = jest.fn();

    // Act
    enqueuePostCommit(undefined, immediateSpy);

    // Assert
    expect(immediateSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates failing post-commit callbacks so subsequent callbacks still run', async () => {
    // Arrange
    const secondCallbackSpy = jest.fn();
    const mockTx = {} as never;
    prisma.$transaction.mockImplementation(async (cb: any) => cb(mockTx));

    // Act
    const result = await runInTransactionWithPostCommit(
      prisma as never,
      async (tx) => {
        enqueuePostCommit(tx, () => {
          throw new Error('Listener failure');
        });
        enqueuePostCommit(tx, secondCallbackSpy);
        return 'committed';
      },
    );

    // Assert
    expect(result).toBe('committed');
    expect(secondCallbackSpy).toHaveBeenCalledTimes(1);
  });
});
