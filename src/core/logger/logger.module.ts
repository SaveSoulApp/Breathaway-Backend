import { Global, Module } from '@nestjs/common';
import { LoggerService } from './logger.service';
import { LoggingInterceptor } from './logging.interceptor';

/**
 * Encapsulates application-wide structured logging configuration and HTTP lifecycle tracing.
 *
 * Registers the Pino-based `LoggerService` and `LoggingInterceptor` globally. Global
 * HTTP exception serialization is handled separately by `GlobalExceptionFilter` and
 * `PrismaExceptionFilter`, registered in `main.ts`.
 *
 * Exports:
 *   - LoggerService: Exposed globally so feature modules can create contextual loggers.
 */
@Global()
@Module({
  providers: [LoggerService, LoggingInterceptor],
  exports: [LoggerService],
})
export class LoggerModule {}
