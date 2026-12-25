import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from './prisma.service';

type PostCommitCallback = () => void;

const postCommitQueues = new WeakMap<object, PostCommitCallback[]>();
const postCommitLogger = new Logger('TransactionPostCommit');

/**
 * Registers `callback` to execute strictly after the surrounding managed
 * transaction commits.
 *
 * When invoked with a `TransactionClient` managed by `runInTransactionWithPostCommit`,
 * the callback is buffered until `prisma.$transaction(...)` resolves successfully and
 * discarded automatically if the transaction rolls back. When invoked with an unmanaged
 * client (e.g. a standalone query or an isolated unit test mock), executes immediately.
 */
export function enqueuePostCommit(
  client: object | undefined,
  callback: PostCommitCallback,
): void {
  const queue = client ? postCommitQueues.get(client) : undefined;
  if (queue) {
    queue.push(callback);
  } else {
    callback();
  }
}

/**
 * Executes a Prisma interactive transaction and flushes any post-commit side effects
 * (domain events, Pub/Sub publishes, audit logs) strictly after PostgreSQL commits.
 *
 * Each post-commit callback is isolated so a synchronous failure in one side effect
 * is logged without dropping remaining callbacks or misreporting a committed
 * database transaction as rolled back.
 */
export async function runInTransactionWithPostCommit<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  let queue: PostCommitCallback[] = [];

  const result = await prisma.$transaction(async (tx) => {
    queue = [];
    postCommitQueues.set(tx as object, queue);
    try {
      return await fn(tx);
    } finally {
      postCommitQueues.delete(tx as object);
    }
  });

  for (const callback of queue) {
    try {
      callback();
    } catch (error) {
      postCommitLogger.error(
        'Post-commit callback failed after transaction commit',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  return result;
}
