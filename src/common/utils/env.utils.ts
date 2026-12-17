import { ConfigService } from '@nestjs/config';

/**
 * Returns `true` when the application is running in a production environment,
 * checking both `NODE_ENV` and `DEPLOYMENT_ENV` consistently across guards,
 * filters, infrastructure providers, and payment/subscription handlers.
 */
export function isProductionEnvironment(
  configService?: ConfigService,
): boolean {
  if (!configService) {
    return false;
  }

  return (
    configService.get<string>('NODE_ENV') === 'production' ||
    configService.get<string>('DEPLOYMENT_ENV') === 'production'
  );
}
