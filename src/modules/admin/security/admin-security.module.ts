import { Global, Module } from '@nestjs/common';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';

import { AdminSecurityController } from './admin-security.controller';
import { AdminSecurityService } from './admin-security.service';
import { AdminTotpService } from './admin-totp.service';

/**
 * Global security module providing per-admin TOTP enrollment, step-up session
 * verification, and admin user management across all `@UseGuards(AdminOidcAuthGuard)`
 * controllers without introducing circular module imports.
 */
@Global()
@Module({
  imports: [IdentityCryptoModule],
  controllers: [AdminSecurityController],
  providers: [AdminTotpService, AdminSecurityService],
  exports: [AdminTotpService, AdminSecurityService],
})
export class AdminSecurityModule {}
