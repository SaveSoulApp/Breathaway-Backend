import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from './prisma.service';

type PostCommitCallback = () => void;

const postCommitQueues = new WeakMap<object, PostCommitCallback[]>();
const postCommitLogger = new Logger('TransactionPostCommit');

/**
 * Drains and executes all queued post-commit callbacks in FIFO order.
 *
 * Isolates each callback so a synchronous failure in one side effect is logged
 * without dropping remaining callbacks or misreporting a committed transaction
 * as rolled back.
 */
function executePostCommitQueue(queue: PostCommitCallback[]): number {
  const pending = queue.splice(0);
  for (const callback of pending) {
    try {
      callback();
    } catch (error) {
      postCommitLogger.error(
        'Post-commit callback failed after transaction commit',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
  return pending.length;
}

/**
 * Registers `callback` to execute strictly after the surrounding managed
 * transaction commits.
 *
 * IMPORTANT: Always pass the `tx` (`Prisma.TransactionClient`) provided by
 * `runInTransactionWithPostCommit`. Passing `this.prisma` (`PrismaService`) or
 * `undefined` bypasses transaction buffering and executes `callback` immediately,
 * before any enclosing transaction commits.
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
 * Explicitly flushes and drains any post-commit callbacks currently queued for
 * `client`, returning the number of callbacks executed.
 *
 * Safe to call if `client` has no active queue (no-op returning `0`). Drained
 * callbacks will not execute a second time when `runInTransactionWithPostCommit`
 * completes.
 */
export function flushPostCommit(client: object | undefined): number {
  const queue = client ? postCommitQueues.get(client) : undefined;
  if (!queue || queue.length === 0) {
    return 0;
  }
  return executePostCommitQueue(queue);
}

/**
 * Acquires an exclusive PostgreSQL row lock (`SELECT ... FOR UPDATE`) on a
 * `PaymentOrder` inside an active Prisma transaction, safely skipping when
 * running against lightweight mock transaction clients that omit `$queryRaw`.
 */
export async function lockPaymentOrderForUpdate(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<void> {
  if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await tx.$queryRaw`SELECT id FROM "PaymentOrder" WHERE id = ${orderId} FOR UPDATE`;
  }
}

/**
 * Executes a Prisma interactive transaction and flushes any post-commit side effects
 * (domain events, Pub/Sub publishes, audit logs) strictly after PostgreSQL commits.
 *
 * Ensure all nested service calls inside `fn` receive `tx` (not `this.prisma`) so
 * `enqueuePostCommit(tx, ...)` buffers side effects until commit succeeds.
 */
export async function runInTransactionWithPostCommit<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  let activeQueue: PostCommitCallback[] = [];
  let committed = false;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const txQueue: PostCommitCallback[] = [];
      activeQueue = txQueue;
      if (tx && typeof tx === 'object') {
        postCommitQueues.set(tx, txQueue);
      }
      try {
        return await fn(tx);
      } finally {
        if (tx && typeof tx === 'object') {
          postCommitQueues.delete(tx);
        }
      }
    });

    committed = true;
    executePostCommitQueue(activeQueue);
    return result;
  } finally {
    if (!committed) {
      activeQueue.length = 0;
    }
  }
}
