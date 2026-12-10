import { Global, Module } from '@nestjs/common';
import { PrismaService } from '@infrastructure/database/prisma.service';

/**
 * Global database infrastructure module exposing the PostgreSQL connection pool
 * and `PrismaService` lifecycle across all feature modules.
 *
 * Exports:
 *   - PrismaService: Singleton PrismaClient wrapper with `pg` pool telemetry and slow-query logging.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
