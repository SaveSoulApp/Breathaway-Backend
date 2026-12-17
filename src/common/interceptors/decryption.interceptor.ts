import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { from, Observable } from 'rxjs';
import { switchMap } from 'rxjs/operators';

import { IdentityCryptoService } from '@core/identity-crypto/identity-crypto.service';

export const DECRYPT_RESPONSE_FIELDS_KEY = 'decrypt_response_fields';

const MAX_TRAVERSAL_DEPTH = 16;
const MAX_BATCH_SIZE = 500;
const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Applies `DecryptionInterceptor` to a route handler or controller with an explicit
 * field-path -> AAD map. Only declared paths containing `enc:v1:` ciphertexts are
 * decrypted, preventing arbitrary response scraping and enforcing AAD separation.
 */
export const DecryptResponse = (fieldAadMap: Record<string, string> = {}) =>
  applyDecorators(
    SetMetadata(DECRYPT_RESPONSE_FIELDS_KEY, fieldAadMap),
    UseInterceptors(DecryptionInterceptor),
  );

/**
 * Route-scoped response interceptor that decrypts ONLY the explicitly declared dot-paths
 * configured via `@DecryptResponse(fieldAadMap)` using their domain-specific AAD context.
 */
@Injectable()
export class DecryptionInterceptor implements NestInterceptor {
  private readonly reflectorInstance: Reflector;

  constructor(
    @Optional()
    private readonly identityCryptoService?: IdentityCryptoService,
    @Optional() reflector?: Reflector,
  ) {
    this.reflectorInstance = reflector ?? new Reflector();
  }

  intercept(
    context: ExecutionContext,
    next: CallHandler<unknown>,
  ): Observable<unknown> {
    const fieldAadMap = this.reflectorInstance.getAllAndOverride<
      Record<string, string>
    >(DECRYPT_RESPONSE_FIELDS_KEY, [context.getHandler(), context.getClass()]);

    if (
      !this.identityCryptoService ||
      !fieldAadMap ||
      Object.keys(fieldAadMap).length === 0
    ) {
      return next.handle();
    }

    return next
      .handle()
      .pipe(
        switchMap((data: unknown) =>
          from(this.decryptPayload(data, fieldAadMap)),
        ),
      );
  }

  /**
   * Resolves only declared `fieldAadMap` dot-paths across top-level objects, arrays,
   * or paginated `{ data: [...] }` envelopes, decrypts them in deduplicated batches grouped
   * by AAD, and returns a shallow-cloned structure with plaintexts substituted.
   */
  async decryptPayload<T = unknown>(
    data: T,
    fieldAadMap: Record<string, string> = {},
  ): Promise<T> {
    if (
      !this.identityCryptoService ||
      data === null ||
      data === undefined ||
      typeof data !== 'object' ||
      Object.keys(fieldAadMap).length === 0
    ) {
      return data;
    }

    const targets = this.resolveTargetItems(data);
    if (targets.length === 0) {
      return data;
    }

    const entries = Object.entries(fieldAadMap).map(([path, aad]) => {
      const rawSegments = path.split('.');
      const hasInvalidSegment = rawSegments.some(
        (s) => s.length === 0 || FORBIDDEN_PATH_KEYS.has(s),
      );
      return {
        segments: hasInvalidSegment ? [] : rawSegments,
        aad,
      };
    });

    // Step 1: Collect unique encrypted values grouped by AAD context and cache matched paths per item
    const valuesByAad = new Map<string, Set<string>>();
    const matchesByItem = new Map<
      Record<string, unknown>,
      { segments: string[]; aad: string; rawValue: string }[]
    >();
    const visitedCollect = new WeakSet<object>();
    let totalCollected = 0;

    for (const item of targets) {
      if (totalCollected >= MAX_BATCH_SIZE) break;
      if (matchesByItem.has(item)) continue;

      visitedCollect.add(item);
      try {
        for (const { segments, aad } of entries) {
          if (segments.length === 0) continue;
          const val = this.getPathValue(item, segments, 0, visitedCollect);
          if (
            typeof val === 'string' &&
            this.identityCryptoService.isEncryptedText(val)
          ) {
            let set = valuesByAad.get(aad);
            if (!set) {
              set = new Set<string>();
              valuesByAad.set(aad, set);
            }
            if (!set.has(val) && totalCollected < MAX_BATCH_SIZE) {
              set.add(val);
              totalCollected++;
            }
            let itemMatches = matchesByItem.get(item);
            if (!itemMatches) {
              itemMatches = [];
              matchesByItem.set(item, itemMatches);
            }
            itemMatches.push({ segments, aad, rawValue: val });
          }
        }
      } finally {
        visitedCollect.delete(item);
      }
    }

    if (totalCollected === 0) {
      return data;
    }

    const identityCrypto = this.identityCryptoService;
    // Step 2: Decrypt unique strings grouped by their declared AAD context
    const decryptedByAad = new Map<string, Map<string, string | null>>();
    await Promise.all(
      Array.from(valuesByAad.entries()).map(async ([aad, valueSet]) => {
        const uniqueValues = Array.from(valueSet);
        const plaintexts = await identityCrypto.decryptBatch(uniqueValues, aad);
        const lookup = new Map<string, string | null>();
        for (let i = 0; i < uniqueValues.length; i++) {
          lookup.set(uniqueValues[i], plaintexts[i]);
        }
        decryptedByAad.set(aad, lookup);
      }),
    );

    // Step 3: Clone only affected response structures with substituted plaintexts
    return this.applyReplacements(data, matchesByItem, decryptedByAad) as T;
  }

  private resolveTargetItems(data: unknown): Record<string, unknown>[] {
    if (Array.isArray(data)) {
      return data.filter((item): item is Record<string, unknown> =>
        this.isPlainInspectableObject(item),
      );
    }

    if (!this.isPlainInspectableObject(data)) {
      return [];
    }

    const record = data as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      return record.data.filter((item): item is Record<string, unknown> =>
        this.isPlainInspectableObject(item),
      );
    }

    return [record];
  }

  private getPathValue(
    current: unknown,
    segments: string[],
    depth: number,
    visited: WeakSet<object>,
  ): unknown {
    if (
      depth >= segments.length ||
      depth > MAX_TRAVERSAL_DEPTH ||
      !this.isPlainInspectableObject(current)
    ) {
      return depth === segments.length ? current : undefined;
    }

    const key = segments[depth];
    if (!Object.prototype.hasOwnProperty.call(current, key)) {
      return undefined;
    }

    const next = (current as Record<string, unknown>)[key];
    if (depth === segments.length - 1) {
      return next;
    }

    if (!this.isPlainInspectableObject(next) || visited.has(next)) {
      return undefined;
    }

    visited.add(next);
    try {
      return this.getPathValue(next, segments, depth + 1, visited);
    } finally {
      visited.delete(next);
    }
  }

  private applyReplacements(
    data: unknown,
    matchesByItem: Map<
      Record<string, unknown>,
      { segments: string[]; aad: string; rawValue: string }[]
    >,
    decryptedByAad: Map<string, Map<string, string | null>>,
  ): unknown {
    if (Array.isArray(data)) {
      return (data as unknown[]).map((item): unknown =>
        this.isPlainInspectableObject(item)
          ? this.cloneAndReplaceObject(
              item as Record<string, unknown>,
              matchesByItem.get(item as Record<string, unknown>),
              decryptedByAad,
            )
          : item,
      );
    }

    if (!this.isPlainInspectableObject(data)) {
      return data;
    }

    const record = data as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      const cloned = this.shallowCloneWithPrototype(record);
      cloned.data = (record.data as unknown[]).map((item): unknown =>
        this.isPlainInspectableObject(item)
          ? this.cloneAndReplaceObject(
              item as Record<string, unknown>,
              matchesByItem.get(item as Record<string, unknown>),
              decryptedByAad,
            )
          : item,
      );
      return cloned;
    }

    return this.cloneAndReplaceObject(
      record,
      matchesByItem.get(record),
      decryptedByAad,
    );
  }

  private cloneAndReplaceObject(
    obj: Record<string, unknown>,
    matches:
      | { segments: string[]; aad: string; rawValue: string }[]
      | undefined,
    decryptedByAad: Map<string, Map<string, string | null>>,
  ): Record<string, unknown> {
    if (!matches || matches.length === 0) {
      return obj;
    }

    const clonedNodes = new WeakMap<object, Record<string, unknown>>();
    const clonedRoot = this.shallowCloneWithPrototype(obj);
    clonedNodes.set(obj, clonedRoot);

    for (const { segments, aad, rawValue } of matches) {
      const lookup = decryptedByAad.get(aad);
      if (!lookup || !lookup.has(rawValue)) {
        continue;
      }

      this.setPathValue(
        clonedRoot,
        segments,
        lookup.get(rawValue) ?? null,
        clonedNodes,
      );
    }

    return clonedRoot;
  }

  private setPathValue(
    target: Record<string, unknown>,
    segments: string[],
    value: string | null,
    clonedNodes: WeakMap<object, Record<string, unknown>>,
  ): void {
    let cursor = target;
    for (let i = 0; i < segments.length - 1; i++) {
      const key = segments[i];
      if (
        FORBIDDEN_PATH_KEYS.has(key) ||
        !Object.prototype.hasOwnProperty.call(cursor, key)
      ) {
        return;
      }
      const next = cursor[key];
      if (!this.isPlainInspectableObject(next)) {
        return;
      }
      let nextClone = clonedNodes.get(next);
      if (!nextClone) {
        nextClone = this.shallowCloneWithPrototype(
          next as Record<string, unknown>,
        );
        clonedNodes.set(next, nextClone);
        cursor[key] = nextClone;
      }
      cursor = nextClone;
    }
    cursor[segments[segments.length - 1]] = value;
  }

  private isPlainInspectableObject(value: unknown): value is object {
    return (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(value instanceof RegExp) &&
      !Buffer.isBuffer(value)
    );
  }

  private shallowCloneWithPrototype(
    obj: Record<string, unknown>,
  ): Record<string, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const clone: Record<string, unknown> = Object.create(
      Object.getPrototypeOf(obj) as object,
    );
    return Object.assign(clone, obj);
  }
}
