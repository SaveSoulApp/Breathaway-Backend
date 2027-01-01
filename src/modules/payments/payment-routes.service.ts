import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { BaseService } from '@core/base';
import { LOG_EVENT, LoggerService } from '@core/logger';
import { PrismaService } from '@infrastructure/database/prisma.service';
import { AuditActionType, AuditActorType } from '@modules/audit/dto';

import {
  CannotDeleteOnlyGatewayException,
  CannotDisableOnlyGatewayException,
  DuplicatePriorityException,
  InvalidAmountRangeException,
  InvalidPriorityStepException,
  InvalidReorderPayloadException,
  RouteAlreadyExistsException,
  RouteNotFoundException,
} from './application/exceptions';
import {
  CreatePaymentRouteRequestDto,
  ListPaymentRoutesQueryDto,
  PaymentRouteResponseDto,
  ReorderPaymentRoutesRequestDto,
  UpdatePaymentRouteRequestDto,
} from './dto';

/**
 * Fixed 32-bit advisory lock namespace ('PGRT') isolating payment route locks
 * from other PostgreSQL advisory locks without 32-bit string-hash collisions.
 */
const PAYMENT_ROUTE_LOCK_NAMESPACE = 0x50475254;

/**
 * Manages payment gateway routing configurations, availability kill-switches,
 * amount boundaries, and contiguous step-based priority re-ranking.
 *
 * ## Key Priority Invariants
 * - For any given country, priorities are strict, contiguous step numbers: 1, 2, ... N.
 * - Step 1 is the primary preferred gateway tried first by `PaymentsService.selectGateway()`.
 * - Inserting or updating a route to Step K automatically shifts surrounding routes
 *   within an atomic database transaction.
 * - Arbitrary or out-of-bounds numbers (such as 900 or 1000) are rejected with
 *   an `InvalidPriorityStepException`.
 */
@Injectable()
export class PaymentRoutesService extends BaseService {
  constructor(
    logger: LoggerService,
    private readonly prisma: PrismaService,
  ) {
    super(logger);
  }

  /**
   * Provisions a new payment gateway route for a specific country.
   *
   * @param dto - Route creation payload.
   * @returns The created payment gateway route.
   * @throws {RouteAlreadyExistsException} If a route for [countryCode, gateway] already exists.
   * @throws {InvalidAmountRangeException} If minAmount > maxAmount.
   * @throws {InvalidPriorityStepException} If priority step is out of bounds (> N + 1).
   */
  async createRoute(
    dto: CreatePaymentRouteRequestDto,
  ): Promise<PaymentRouteResponseDto> {
    const countryCode = dto.countryCode.toUpperCase().trim();
    const { gateway } = dto;

    this.validateAmountRange(dto.minAmount, dto.maxAmount);

    const created = await this.prisma.$transaction(async (tx) => {
      await this.acquireCountryLock(tx, countryCode);

      const existingRoutes = await tx.paymentGatewayRoute.findMany({
        where: { countryCode },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, gateway: true, priority: true },
      });

      if (existingRoutes.some((r) => r.gateway === gateway)) {
        throw new RouteAlreadyExistsException(countryCode, gateway);
      }

      const existingCount = existingRoutes.length;

      // Rule: Cannot create the first/only gateway for a country as disabled
      if (existingCount === 0 && dto.enabled === false) {
        throw new CannotDisableOnlyGatewayException(countryCode);
      }

      const targetPriority = dto.priority ?? existingCount + 1;

      if (targetPriority < 1 || targetPriority > existingCount + 1) {
        throw new InvalidPriorityStepException(
          targetPriority,
          1,
          existingCount + 1,
          countryCode,
        );
      }

      // Re-sequence existing routes contiguously around the insertion slot so any
      // pre-existing priority gaps (e.g. an orphaned route at step 2) heal atomically.
      await this.resequenceRoutes(tx, existingRoutes, targetPriority);

      const newRoute = await tx.paymentGatewayRoute.create({
        data: {
          countryCode,
          gateway,
          priority: targetPriority,
          enabled: dto.enabled ?? true,
          minAmount: dto.minAmount ?? null,
          maxAmount: dto.maxAmount ?? null,
        },
      });

      // Strict priority verification: ensure no duplicate priorities exist for this country
      await this.verifyUniquePriorities(tx, countryCode);

      return newRoute;
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED,
      userId: 'SYSTEM',
      resourceId: created.id,
      actorType: AuditActorType.ADMIN,
      metadata: {
        operation: 'create',
        countryCode,
        gateway,
        priority: created.priority,
        enabled: created.enabled,
      },
    });

    this.logger.event(LOG_EVENT.PAYMENT_ROUTE_CREATED, {
      routeId: created.id,
      countryCode,
      gateway,
      priority: created.priority,
      enabled: created.enabled,
    });

    return created;
  }

  /**
   * Retrieves all payment gateway routes matching optional query filters,
   * sorted by countryCode ASC, priority ASC.
   *
   * @param query - Optional countryCode, enabled, and gateway filters.
   * @returns Array of payment gateway routes.
   */
  async listRoutes(
    query: ListPaymentRoutesQueryDto,
  ): Promise<PaymentRouteResponseDto[]> {
    const where: Prisma.PaymentGatewayRouteWhereInput = {
      ...(query.countryCode
        ? { countryCode: query.countryCode.toUpperCase().trim() }
        : {}),
      ...(query.enabled !== undefined ? { enabled: query.enabled } : {}),
      ...(query.gateway ? { gateway: query.gateway } : {}),
    };

    return this.prisma.paymentGatewayRoute.findMany({
      where,
      orderBy: [{ countryCode: 'asc' }, { priority: 'asc' }],
    });
  }

  /**
   * Retrieves a single payment gateway route by its ULID.
   *
   * @param id - Route ULID.
   * @returns The matching payment gateway route.
   * @throws {RouteNotFoundException} If the route does not exist.
   */
  async getRouteById(id: string): Promise<PaymentRouteResponseDto> {
    const route = await this.prisma.paymentGatewayRoute.findUnique({
      where: { id },
    });

    if (!route) {
      throw new RouteNotFoundException(id);
    }

    return route;
  }

  /**
   * Updates an existing payment gateway route's enabled status, amount boundaries,
   * or priority step.
   *
   * @param id - Route ULID.
   * @param dto - Update payload.
   * @returns The updated payment gateway route.
   * @throws {RouteNotFoundException} If the route does not exist.
   * @throws {InvalidAmountRangeException} If minAmount > maxAmount.
   * @throws {InvalidPriorityStepException} If priority step is out of bounds (> N).
   */
  async updateRoute(
    id: string,
    dto: UpdatePaymentRouteRequestDto,
  ): Promise<PaymentRouteResponseDto> {
    const { updated, oldPriority } = await this.prisma.$transaction(
      async (tx) => {
        const initialRoute = await tx.paymentGatewayRoute.findUnique({
          where: { id },
          select: { id: true, countryCode: true },
        });

        if (!initialRoute) {
          throw new RouteNotFoundException(id);
        }

        const { countryCode } = initialRoute;
        await this.acquireCountryLock(tx, countryCode);

        const countryRoutes = await tx.paymentGatewayRoute.findMany({
          where: { countryCode },
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        });

        const route = countryRoutes.find((r) => r.id === id);
        if (!route) {
          throw new RouteNotFoundException(id);
        }

        const effectiveMin =
          dto.minAmount !== undefined ? dto.minAmount : route.minAmount;
        const effectiveMax =
          dto.maxAmount !== undefined ? dto.maxAmount : route.maxAmount;
        this.validateAmountRange(effectiveMin, effectiveMax);

        // Rule: Cannot disable the only enabled gateway for the country
        if (dto.enabled === false && route.enabled === true) {
          const enabledCount = countryRoutes.filter((r) => r.enabled).length;
          if (enabledCount <= 1) {
            throw new CannotDisableOnlyGatewayException(countryCode);
          }
        }

        const mutableFields: Prisma.PaymentGatewayRouteUpdateInput = {
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
          ...(dto.minAmount !== undefined ? { minAmount: dto.minAmount } : {}),
          ...(dto.maxAmount !== undefined ? { maxAmount: dto.maxAmount } : {}),
        };

        if (dto.priority !== undefined) {
          const existingCount = countryRoutes.length;
          const targetPriority = dto.priority;

          if (targetPriority < 1 || targetPriority > existingCount) {
            throw new InvalidPriorityStepException(
              targetPriority,
              1,
              existingCount,
              countryCode,
            );
          }

          const otherRoutes = countryRoutes.filter((r) => r.id !== route.id);
          await this.resequenceRoutes(tx, otherRoutes, targetPriority);

          const res = await tx.paymentGatewayRoute.update({
            where: { id: route.id },
            data: {
              priority: targetPriority,
              ...mutableFields,
            },
          });

          await this.verifyUniquePriorities(tx, countryCode);

          return { updated: res, oldPriority: route.priority };
        }

        const res = await tx.paymentGatewayRoute.update({
          where: { id: route.id },
          data: mutableFields,
        });

        return { updated: res, oldPriority: route.priority };
      },
    );

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED,
      userId: 'SYSTEM',
      resourceId: updated.id,
      actorType: AuditActorType.ADMIN,
      metadata: {
        operation: 'update',
        countryCode: updated.countryCode,
        gateway: updated.gateway,
        updatedFields: Object.keys(dto),
        priority: updated.priority,
        enabled: updated.enabled,
      },
    });

    this.logger.event(LOG_EVENT.PAYMENT_ROUTE_UPDATED, {
      routeId: updated.id,
      countryCode: updated.countryCode,
      gateway: updated.gateway,
      ...(dto.priority !== undefined
        ? { oldPriority, newPriority: updated.priority }
        : { priority: updated.priority }),
      enabled: updated.enabled,
    });

    return updated;
  }

  /**
   * Toggles the enabled state of a payment gateway route (circuit breaker).
   *
   * @param id - Route ULID.
   * @returns The updated payment gateway route.
   * @throws {RouteNotFoundException} If the route does not exist.
   */
  async toggleRoute(id: string): Promise<PaymentRouteResponseDto> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const initialRoute = await tx.paymentGatewayRoute.findUnique({
        where: { id },
        select: { id: true, countryCode: true },
      });

      if (!initialRoute) {
        throw new RouteNotFoundException(id);
      }

      await this.acquireCountryLock(tx, initialRoute.countryCode);

      const route = await tx.paymentGatewayRoute.findUnique({
        where: { id },
      });

      if (!route) {
        throw new RouteNotFoundException(id);
      }

      // Rule: Cannot disable the only gateway for the country
      if (route.enabled === true) {
        const enabledCount = await tx.paymentGatewayRoute.count({
          where: { countryCode: route.countryCode, enabled: true },
        });
        if (enabledCount <= 1) {
          throw new CannotDisableOnlyGatewayException(route.countryCode);
        }
      }

      return tx.paymentGatewayRoute.update({
        where: { id },
        data: { enabled: !route.enabled },
      });
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED,
      userId: 'SYSTEM',
      resourceId: id,
      actorType: AuditActorType.ADMIN,
      metadata: {
        operation: 'toggle',
        countryCode: updated.countryCode,
        gateway: updated.gateway,
        enabled: updated.enabled,
      },
    });

    this.logger.event(LOG_EVENT.PAYMENT_ROUTE_TOGGLED, {
      routeId: id,
      countryCode: updated.countryCode,
      gateway: updated.gateway,
      enabled: updated.enabled,
    });

    return updated;
  }

  /**
   * Atomically reorders all priority steps for a specific country using an
   * ordered list of route IDs.
   *
   * @param dto - Country and ordered route ID array (index 0 = step 1).
   * @returns The newly ordered list of routes for the country.
   * @throws {InvalidReorderPayloadException} If routeIds does not match the exact set of routes for the country.
   */
  async reorderRoutes(
    dto: ReorderPaymentRoutesRequestDto,
  ): Promise<PaymentRouteResponseDto[]> {
    const countryCode = dto.countryCode.toUpperCase().trim();

    const reordered = await this.prisma.$transaction(async (tx) => {
      await this.acquireCountryLock(tx, countryCode);

      const existingRoutes = await tx.paymentGatewayRoute.findMany({
        where: { countryCode },
        select: { id: true, priority: true },
      });

      const priorityById = new Map(
        existingRoutes.map((r) => [r.id, r.priority]),
      );

      if (
        dto.routeIds.length !== existingRoutes.length ||
        new Set(dto.routeIds).size !== existingRoutes.length ||
        !dto.routeIds.every((id) => priorityById.has(id))
      ) {
        throw new InvalidReorderPayloadException(
          `The routeIds array must contain all ${existingRoutes.length} route IDs for country '${countryCode}' without omissions or duplicates.`,
        );
      }

      for (let index = 0; index < dto.routeIds.length; index++) {
        const routeId = dto.routeIds[index];
        const desiredPriority = index + 1;
        if (priorityById.get(routeId) !== desiredPriority) {
          await tx.paymentGatewayRoute.update({
            where: { id: routeId },
            data: { priority: desiredPriority },
          });
        }
      }

      await this.verifyUniquePriorities(tx, countryCode);

      return tx.paymentGatewayRoute.findMany({
        where: { countryCode },
        orderBy: { priority: 'asc' },
      });
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED,
      userId: 'SYSTEM',
      actorType: AuditActorType.ADMIN,
      metadata: {
        operation: 'reorder',
        countryCode,
        routeOrder: dto.routeIds,
      },
    });

    this.logger.event(LOG_EVENT.PAYMENT_ROUTE_REORDERED, {
      countryCode,
      routeOrder: dto.routeIds,
    });

    return reordered;
  }

  /**
   * Deletes a payment gateway route and atomically compacts priority steps
   * for remaining routes in that country to maintain a contiguous sequence.
   *
   * @param id - Route ULID.
   * @throws {RouteNotFoundException} If the route does not exist.
   * @throws {CannotDeleteOnlyGatewayException} If attempting to delete the only gateway for the country.
   */
  async deleteRoute(id: string): Promise<void> {
    const deletedRoute = await this.prisma.$transaction(async (tx) => {
      const initialRoute = await tx.paymentGatewayRoute.findUnique({
        where: { id },
        select: { id: true, countryCode: true },
      });

      if (!initialRoute) {
        throw new RouteNotFoundException(id);
      }

      await this.acquireCountryLock(tx, initialRoute.countryCode);

      const countryRoutes = await tx.paymentGatewayRoute.findMany({
        where: { countryCode: initialRoute.countryCode },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, gateway: true, priority: true },
      });

      const route = countryRoutes.find((r) => r.id === id);
      if (!route) {
        throw new RouteNotFoundException(id);
      }

      // Rule: Cannot delete the only gateway for the country
      if (countryRoutes.length <= 1) {
        throw new CannotDeleteOnlyGatewayException(initialRoute.countryCode);
      }

      await tx.paymentGatewayRoute.delete({ where: { id } });

      const remainingRoutes = countryRoutes.filter((r) => r.id !== id);
      await this.resequenceRoutes(tx, remainingRoutes);

      // Strict priority verification: ensure no duplicate priorities exist
      await this.verifyUniquePriorities(tx, initialRoute.countryCode);

      return {
        countryCode: initialRoute.countryCode,
        gateway: route.gateway,
        priority: route.priority,
      };
    });

    this.emitAuditLog({
      actionType: AuditActionType.ADMIN_PAYMENT_ROUTE_UPDATED,
      userId: 'SYSTEM',
      resourceId: id,
      actorType: AuditActorType.ADMIN,
      metadata: {
        operation: 'delete',
        countryCode: deletedRoute.countryCode,
        gateway: deletedRoute.gateway,
        deletedPriority: deletedRoute.priority,
      },
    });

    this.logger.event(LOG_EVENT.PAYMENT_ROUTE_DELETED, {
      routeId: id,
      countryCode: deletedRoute.countryCode,
      gateway: deletedRoute.gateway,
      deletedPriority: deletedRoute.priority,
    });
  }

  /**
   * Acquires a transaction-scoped PostgreSQL advisory lock keyed by `(namespace, countryKey)`
   * using a deterministic ASCII encoding of `countryCode` (2-letter ISO code) so concurrent
   * route mutations for the same country serialize without 32-bit hash collisions.
   */
  private async acquireCountryLock(
    tx: Prisma.TransactionClient,
    countryCode: string,
  ): Promise<void> {
    const countryLockKey = this.encodeCountryLockKey(countryCode);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYMENT_ROUTE_LOCK_NAMESPACE}, ${countryLockKey})`;
  }

  /**
   * Deterministically encodes an uppercase ISO country code (up to 4 ASCII bytes)
   * into a collision-free signed 32-bit integer for `pg_advisory_xact_lock(int4, int4)`.
   */
  private encodeCountryLockKey(countryCode: string): number {
    const normalized = countryCode.toUpperCase().trim();
    let encoded = 0;
    for (let i = 0; i < Math.min(normalized.length, 4); i++) {
      encoded = (encoded << 8) | (normalized.charCodeAt(i) & 0xff);
    }
    return encoded | 0;
  }

  /**
   * Re-sequences an ordered list of routes to contiguous steps `1..N`, optionally
   * reserving `reservedStep` for a newly inserted or repositioned route.
   */
  private async resequenceRoutes(
    tx: Prisma.TransactionClient,
    orderedRoutes: ReadonlyArray<{ id: string; priority: number }>,
    reservedStep?: number,
  ): Promise<void> {
    for (let index = 0; index < orderedRoutes.length; index++) {
      const route = orderedRoutes[index];
      const desiredPriority =
        reservedStep !== undefined && index + 1 >= reservedStep
          ? index + 2
          : index + 1;

      if (route.priority !== desiredPriority) {
        await tx.paymentGatewayRoute.update({
          where: { id: route.id },
          data: { priority: desiredPriority },
        });
      }
    }
  }

  /**
   * Enforces that minAmount is strictly less than maxAmount when both are defined.
   *
   * @param minAmount - Lower amount boundary.
   * @param maxAmount - Upper amount boundary.
   * @throws {InvalidAmountRangeException} If minAmount >= maxAmount.
   */
  private validateAmountRange(
    minAmount?: number | null,
    maxAmount?: number | null,
  ): void {
    if (
      minAmount !== undefined &&
      minAmount !== null &&
      maxAmount !== undefined &&
      maxAmount !== null &&
      minAmount >= maxAmount
    ) {
      throw new InvalidAmountRangeException(minAmount, maxAmount);
    }
  }

  /**
   * Verifies that all routes for a country have strictly unique priority steps.
   *
   * @param tx - Active database transaction client.
   * @param countryCode - Target country code.
   * @throws {DuplicatePriorityException} If duplicate priority steps exist for the country.
   */
  private async verifyUniquePriorities(
    tx: Prisma.TransactionClient,
    countryCode: string,
  ): Promise<void> {
    const routes = await tx.paymentGatewayRoute.findMany({
      where: { countryCode },
      select: { priority: true },
      orderBy: { priority: 'asc' },
    });

    const seen = new Set<number>();
    for (const r of routes ?? []) {
      if (seen.has(r.priority)) {
        throw new DuplicatePriorityException(countryCode, r.priority);
      }
      seen.add(r.priority);
    }
  }
}
