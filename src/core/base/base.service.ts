import { Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ClsService } from 'nestjs-cls';

import { ContextualLogger, LoggerService } from '@core/logger';
import { AUDIT_LOG_EVENT } from '@modules/audit/constants/audit.constants';
import { AuditActorType, AuditEventRequestDto } from '@modules/audit/dto';

/**
 * Foundational service class that provides common infrastructure capabilities to all domain services.
 *
 * Automatically provisions a context-aware logger instance and injects the global event emitter
 * and CLS (Continuation-Local Storage) context. This ensures consistent logging and audit trail
 * emission across the entire service layer without boilerplate.
 */
export abstract class BaseService {
  protected readonly logger: ContextualLogger;

  @Inject(EventEmitter2)
  protected readonly eventEmitter: EventEmitter2;

  @Inject(ClsService)
  protected readonly cls: ClsService;

  constructor(loggerService: LoggerService) {
    this.logger = loggerService.forContext(this.constructor.name);
  }

  /**
   * Emits a standardized audit log event for compliance and tracking purposes.
   *
   * Automatically enriches the provided payload with `occurredAt`, `actorType`, `actorId`
   * (when initiated by an admin), and the current request's IP address, user-agent,
   * and request ID — all extracted from the CLS context. The `requestId` in `metadata`
   * allows any downstream Pub/Sub consumer to correlate an audit event back to its
   * originating Cloud Logging trace with a single query.
   *
   * @param payload - The base audit event details (action, resource, user, etc.) to be recorded.
   */
  protected emitAuditLog(payload: AuditEventRequestDto): void {
    const ipAddress = this.cls?.get<string | undefined>('ipAddress');
    const userAgent = this.cls?.get<string | undefined>('userAgent');
    const requestId = this.cls?.get<string | undefined>('requestId');
    const adminEmail = this.cls?.get<string | undefined>('adminEmail');
    const adminSub = this.cls?.get<string | undefined>('adminSub');
    const adminEmailHash = this.cls?.get<string | undefined>('adminEmailHash');

    const resolvedActorType =
      payload.actorType ??
      (adminEmail || adminSub ? AuditActorType.ADMIN : AuditActorType.USER);
    const resolvedActorId =
      payload.actorId ??
      (resolvedActorType === AuditActorType.ADMIN
        ? (adminSub ?? adminEmailHash)
        : undefined);

    const hasMetadataContext =
      Boolean(payload.metadata) ||
      Boolean(userAgent) ||
      Boolean(requestId) ||
      Boolean(adminEmail) ||
      Boolean(adminSub) ||
      Boolean(adminEmailHash);

    const enrichedPayload: AuditEventRequestDto = {
      ...payload,
      occurredAt: payload.occurredAt ?? new Date().toISOString(),
      actorType: resolvedActorType,
      ...(resolvedActorId && { actorId: resolvedActorId }),
      ...(payload.ipAddress || ipAddress
        ? { ipAddress: payload.ipAddress || ipAddress }
        : {}),
      ...(hasMetadataContext && {
        metadata: {
          ...payload.metadata,
          ...(userAgent && { userAgent }),
          ...(requestId && { requestId }),
          ...(adminEmail && { adminEmail }),
          ...(adminSub && { adminSub }),
          ...(adminEmailHash && { adminEmailHash }),
        },
      }),
    };

    this.eventEmitter.emit(AUDIT_LOG_EVENT, enrichedPayload);
  }
}
