import { Inject, Injectable, Optional } from '@nestjs/common';
import Redis from 'ioredis';

import { serializeError } from '@common/utils/error.utils';
import { ContextualLogger, LoggerService } from '@core/logger';

import {
  RedisCircuitBreakerService,
  RedisCircuitOpenException,
} from './redis-circuit-breaker.service';
import { REDIS_CLIENT } from './redis.constants';

export interface RedisSetOptions {
  ttlSeconds?: number;
  nx?: boolean;
}

/**
 * Resilient, centralized Redis service encapsulating caching and ephemeral token operations.
 *
 * Provides a driver-agnostic abstraction preventing domain services from coupling
 * directly to the underlying `ioredis` npm package. Integrates with `RedisCircuitBreakerService`
 * to fail fast during Redis outages and handles null/optional configurations gracefully.
 */
@Injectable()
export class RedisService {
  private readonly logger: ContextualLogger;

  constructor(
    @Optional()
    @Inject(REDIS_CLIENT)
    private readonly client: Redis | null,
    loggerService: LoggerService,
    @Optional()
    private readonly circuitBreaker?: RedisCircuitBreakerService,
  ) {
    this.logger = loggerService.forContext(RedisService.name);
  }

  /**
   * Returns whether a live Redis connection is configured and active.
   */
  get isConfigured(): boolean {
    return this.client !== null;
  }

  /**
   * Returns direct access to the underlying Redis driver instance when raw
   * pipelines or multi/exec commands are required.
   */
  get rawClient(): Redis | null {
    return this.client;
  }

  /**
   * Executes a Redis operation guarded by the shared circuit breaker, updating
   * circuit state on outcome and preserving uniform error logging.
   */
  private async executeWithCircuitBreaker<T>(
    message: string,
    step: string,
    logMeta: Record<string, unknown>,
    operation: (client: Redis) => Promise<T>,
  ): Promise<T> {
    if (this.circuitBreaker && !this.circuitBreaker.canExecute()) {
      throw new RedisCircuitOpenException();
    }

    try {
      const result = await operation(this.client!);
      this.circuitBreaker?.recordSuccess();
      return result;
    } catch (error) {
      this.circuitBreaker?.recordFailure(error);
      this.logger.error(message, {
        step,
        ...logMeta,
        err: serializeError(error),
      });
      throw error;
    }
  }

  /**
   * Retrieves a string value by key from Redis.
   *
   * @param key - The cache key to retrieve.
   * @returns The string value, or null if the key does not exist or Redis is unconfigured.
   */
  async get(key: string): Promise<string | null> {
    if (!this.client) return null;
    return this.executeWithCircuitBreaker(
      'Redis GET failed',
      'redis_get',
      { key },
      (client) => client.get(key),
    );
  }

  /**
   * Retrieves multiple string values in a single Redis round-trip (`MGET`).
   *
   * @param keys - Cache keys to retrieve.
   * @returns Array of string values or nulls aligned with `keys`.
   */
  async mget(...keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    if (!this.client) return keys.map(() => null);
    return this.executeWithCircuitBreaker(
      'Redis MGET failed',
      'redis_mget',
      { keys },
      (client) => client.mget(...keys),
    );
  }

  /**
   * Sets a key-value pair in Redis with optional TTL and conditional NX semantics.
   *
   * Overloaded to accept either an options object or standard ioredis arguments ('EX', ttl, 'NX').
   *
   * @param key - The cache key to set.
   * @param value - The string value to store.
   * @param modeOrOptions - Options object or standard 'EX' mode flag.
   * @param ttl - TTL in seconds when using positional arguments.
   * @param flag - 'NX' conditional flag when using positional arguments.
   * @returns 'OK' if successfully set, null if condition not met or Redis is unconfigured.
   */
  async set(
    key: string,
    value: string,
    modeOrOptions?: 'EX' | number | RedisSetOptions,
    ttl?: number,
    flag?: 'NX',
  ): Promise<string | null> {
    if (!this.client) return null;

    return this.executeWithCircuitBreaker(
      'Redis SET failed',
      'redis_set',
      { key },
      (client) => {
        // Positional arguments: set(key, value, 'EX', ttl, 'NX')
        if (modeOrOptions === 'EX' && typeof ttl === 'number') {
          if (flag === 'NX') {
            return client.set(key, value, 'EX', ttl, 'NX');
          }
          return client.set(key, value, 'EX', ttl);
        }

        // Shorthand numeric TTL: set(key, value, ttlSeconds)
        if (typeof modeOrOptions === 'number') {
          return client.set(key, value, 'EX', modeOrOptions);
        }

        // Structured options: set(key, value, { ttlSeconds: 60, nx: true })
        if (typeof modeOrOptions === 'object' && modeOrOptions !== null) {
          const { ttlSeconds, nx } = modeOrOptions;
          if (ttlSeconds && nx) {
            return client.set(key, value, 'EX', ttlSeconds, 'NX');
          }
          if (ttlSeconds) {
            return client.set(key, value, 'EX', ttlSeconds);
          }
          if (nx) {
            return client.set(key, value, 'NX');
          }
        }

        return client.set(key, value);
      },
    );
  }

  /**
   * Deletes one or more keys from Redis.
   *
   * @param keys - One or more keys to delete.
   * @returns The number of keys deleted (0 if absent or Redis is unconfigured).
   */
  async del(...keys: string[]): Promise<number> {
    if (!this.client || keys.length === 0) return 0;
    return this.executeWithCircuitBreaker(
      'Redis DEL failed',
      'redis_del',
      { keys },
      (client) => client.del(...keys),
    );
  }

  /**
   * Atomically fetches and deletes a key in a single Redis round-trip (`GETDEL`).
   * Used for single-use secret/OTP consumption to eliminate GET-then-DEL races.
   *
   * @param key - Cache key.
   * @returns The deleted value as a string, null if absent, or null if Redis is unconfigured.
   */
  async getdel(key: string): Promise<string | null> {
    if (!this.client) return null;
    return this.executeWithCircuitBreaker(
      'Redis GETDEL failed',
      'redis_getdel',
      { key },
      (client) => client.getdel(key),
    );
  }

  /**
   * Adds one or more members to a set stored at key.
   *
   * @param key - The set key.
   * @param members - Members to add.
   * @returns Number of elements that were added to the set.
   */
  async sadd(key: string, ...members: string[]): Promise<number> {
    if (!this.client || members.length === 0) return 0;
    return this.executeWithCircuitBreaker(
      'Redis SADD failed',
      'redis_sadd',
      { key },
      (client) => client.sadd(key, ...members),
    );
  }

  /**
   * Returns all members of the set value stored at key.
   *
   * @param key - The set key.
   * @returns Array of set members (empty array if key doesn't exist or Redis is unconfigured).
   */
  async smembers(key: string): Promise<string[]> {
    if (!this.client) return [];
    return this.executeWithCircuitBreaker(
      'Redis SMEMBERS failed',
      'redis_smembers',
      { key },
      (client) => client.smembers(key),
    );
  }

  /**
   * Removes one or more members from a set stored at key.
   *
   * @param key - The set key.
   * @param members - Members to remove.
   * @returns Number of members that were removed from the set.
   */
  async srem(key: string, ...members: string[]): Promise<number> {
    if (!this.client || members.length === 0) return 0;
    return this.executeWithCircuitBreaker(
      'Redis SREM failed',
      'redis_srem',
      { key },
      (client) => client.srem(key, ...members),
    );
  }

  /**
   * Determines whether a member belongs to the set stored at key.
   *
   * @param key - The set key.
   * @param member - The member to check.
   * @returns True if the member is an element of the set, false if absent or Redis is unconfigured.
   */
  async sismember(key: string, member: string): Promise<boolean> {
    if (!this.client) return false;
    return this.executeWithCircuitBreaker(
      'Redis SISMEMBER failed',
      'redis_sismember',
      { key, member },
      async (client) => {
        const result = await client.sismember(key, member);
        return result === 1;
      },
    );
  }

  /**
   * Adds a member to a set and sets its expiration atomically using a Redis pipeline.
   *
   * Eliminates a network roundtrip and ensures the key is never left without an expiration.
   *
   * @param key - The set key.
   * @param member - The member to add to the set.
   * @param ttlSeconds - Expiration duration in seconds.
   * @returns Number of members added (0 if member already exists or Redis is unconfigured).
   */
  async saddWithExpire(
    key: string,
    member: string,
    ttlSeconds: number,
  ): Promise<number> {
    if (!this.client) return 0;
    return this.executeWithCircuitBreaker(
      'Redis SADD with EXPIRE failed',
      'redis_sadd_expire',
      { key, member, ttlSeconds },
      async (client) => {
        const pipeline = client.pipeline();
        pipeline.sadd(key, member);
        pipeline.expire(key, ttlSeconds);
        const results = await pipeline.exec();

        if (!results) return 0;
        const [saddErr, saddRes] = results[0];
        if (saddErr) throw saddErr;
        const [expireErr] = results[1];
        if (expireErr) throw expireErr;

        return typeof saddRes === 'number' ? saddRes : 1;
      },
    );
  }

  /**
   * Sets a timeout on key in seconds.
   *
   * @param key - The key to set expiration on.
   * @param seconds - Expiration duration in seconds.
   * @returns 1 if the timeout was set, 0 if key does not exist or Redis is unconfigured.
   */
  async expire(key: string, seconds: number): Promise<number> {
    if (!this.client) return 0;
    return this.executeWithCircuitBreaker(
      'Redis EXPIRE failed',
      'redis_expire',
      { key },
      (client) => client.expire(key, seconds),
    );
  }

  /**
   * Pings the Redis server to verify responsiveness and liveness.
   *
   * Bypasses the circuit breaker's OPEN gate so `/ready` probes accurately detect
   * recovery and proactively close the circuit once Redis responds cleanly.
   *
   * @returns 'PONG' on success, or null if Redis is unconfigured.
   */
  async ping(): Promise<string | null> {
    if (!this.client) return null;
    try {
      const result = await this.client.ping();
      this.circuitBreaker?.recordSuccess();
      return result;
    } catch (error) {
      this.circuitBreaker?.recordFailure(error);
      throw error;
    }
  }

  /**
   * Returns the remaining time-to-live of a key in seconds.
   *
   * @param key - Cache key.
   * @returns Remaining TTL in seconds, -1 if no TTL, -2 if key does not exist.
   */
  async ttl(key: string): Promise<number> {
    if (!this.client) return -2;
    return this.executeWithCircuitBreaker(
      'Redis TTL failed',
      'redis_ttl',
      { key },
      (client) => client.ttl(key),
    );
  }

  /**
   * Increments the number stored at key by one.
   *
   * @param key - Cache key.
   * @returns Value of key after increment, or 0 if Redis is unconfigured.
   */
  async incr(key: string): Promise<number> {
    if (!this.client) return 0;
    return this.executeWithCircuitBreaker(
      'Redis INCR failed',
      'redis_incr',
      { key },
      (client) => client.incr(key),
    );
  }

  /**
   * Atomically increments a numeric key and attaches a time-to-live expiration
   * if the key was freshly created (hits === 1) or currently has no TTL (ttl === -1).
   *
   * Preserves the fixed/tumbling rate limit window without sliding or extending the
   * expiration on subsequent increments.
   *
   * @param key - Cache key.
   * @param ttlSeconds - Expiration duration in seconds for the window.
   * @returns Value of the key after increment, or 0 if Redis is unconfigured.
   */
  async incrWithTtl(key: string, ttlSeconds: number): Promise<number> {
    if (!this.client) return 0;
    return this.executeWithCircuitBreaker(
      'Redis INCR with TTL failed',
      'redis_incr_ttl',
      { key, ttlSeconds },
      async (client) => {
        const luaScript = `
        local current = redis.call('INCR', KEYS[1])
        if current == 1 then
          redis.call('EXPIRE', KEYS[1], ARGV[1])
        elseif redis.call('TTL', KEYS[1]) == -1 then
          redis.call('EXPIRE', KEYS[1], ARGV[1])
        end
        return current
      `;
        const result = await client.eval(luaScript, 1, key, ttlSeconds);
        return typeof result === 'number'
          ? result
          : parseInt(String(result), 10);
      },
    );
  }

  /**
   * Executes a Lua script against Redis with driver-level error handling and logging.
   *
   * @param script - Lua script source code.
   * @param keys - Array of Redis keys accessible as KEYS[1..n] in the script.
   * @param args - Array of scalar arguments accessible as ARGV[1..m] in the script.
   * @returns Result of the Lua script execution, or null if Redis is unconfigured.
   */
  async eval<T = unknown>(
    script: string,
    keys: string[],
    args: (string | number)[] = [],
  ): Promise<T | null> {
    if (!this.client) return null;
    return this.executeWithCircuitBreaker(
      'Redis EVAL failed',
      'redis_eval',
      { keyCount: keys.length, keys },
      (client) =>
        client.eval(script, keys.length, ...keys, ...args) as Promise<T>,
    );
  }
}
