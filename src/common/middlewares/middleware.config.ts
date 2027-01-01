import { MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { SWAGGER_PROTECTED_PATHS } from 'src/config/swagger.constants';
import { RequestIdMiddleware } from './request-id.middleware';
import { TimezoneMiddleware } from './timezone.middleware';

/**
 * Centralises all middleware consumer configuration for the application.
 * Called from `AppModule.configure()` to keep the module class lean.
 *
 * Exclusion rationale:
 * - PubSub routes: Google Cloud Pub/Sub push subscriptions do not send app headers.
 * - Swagger routes: Browsers loading Swagger UI never send `x-request-id`.
 *   Each Swagger doc registers four addressable paths:
 *     1. /api/public          → Swagger UI HTML page
 *     2. /api/public/(.*)     → static assets under the path prefix
 *     3. /api/public-json     → OpenAPI JSON spec
 *     4. /api/public-yaml     → OpenAPI YAML spec
 */
export function configureMiddleware(consumer: MiddlewareConsumer): void {
  const pubSubExclusions = [
    { path: 'pubsub/*path', method: RequestMethod.ALL },
    { path: 'v1/pubsub/*path', method: RequestMethod.ALL },
    { path: 'api/v1/pubsub/*path', method: RequestMethod.ALL },
  ];

  const swaggerExclusions = SWAGGER_PROTECTED_PATHS.flatMap((path) => [
    { path, method: RequestMethod.ALL },
    { path: `${path}/*path`, method: RequestMethod.ALL },
    { path: `${path}-json`, method: RequestMethod.ALL },
    { path: `${path}-yaml`, method: RequestMethod.ALL },
  ]);

  const browserExclusions = [
    { path: 'favicon.ico', method: RequestMethod.GET },
    { path: 'apple-touch-icon.png', method: RequestMethod.GET },
    { path: 'apple-touch-icon-precomposed.png', method: RequestMethod.GET },
  ];

  const internalJobExclusions = [
    { path: 'internal/jobs/*path', method: RequestMethod.ALL },
    { path: 'v1/internal/jobs/*path', method: RequestMethod.ALL },
    { path: 'api/v1/internal/jobs/*path', method: RequestMethod.ALL },
  ];

  // External webhook callbacks (Meta, Razorpay, Cashfree, RevenueCat, Apple/Google subscriptions)
  // do not carry internal tracing headers (`x-request-id`).
  const webhookExclusions = [
    { path: 'webhooks/*path', method: RequestMethod.ALL },
    { path: 'v1/webhooks/*path', method: RequestMethod.ALL },
    { path: 'api/v1/webhooks/*path', method: RequestMethod.ALL },
    { path: 'subscriptions/webhooks/*path', method: RequestMethod.ALL },
    { path: 'v1/subscriptions/webhooks/*path', method: RequestMethod.ALL },
    { path: 'api/v1/subscriptions/webhooks/*path', method: RequestMethod.ALL },
  ];

  // Health and readiness probes (Cloud Run, load balancers, uptime monitors, browser diagnostics)
  const healthExclusions = [
    { path: 'health', method: RequestMethod.GET },
    { path: 'ready', method: RequestMethod.GET },
    { path: 'api/health', method: RequestMethod.GET },
    { path: 'api/ready', method: RequestMethod.GET },
    { path: 'api/v1/health', method: RequestMethod.GET },
    { path: 'api/v1/ready', method: RequestMethod.GET },
  ];

  // Public email unsubscribe links clicked from browsers or invoked via RFC 8058 mail clients
  // do not carry internal client tracing headers (`x-request-id` or `x-timezone`).
  const publicPreferencesExclusions = [
    { path: 'preferences/unsubscribe', method: RequestMethod.GET },
    { path: 'preferences/unsubscribe', method: RequestMethod.POST },
    { path: 'v1/preferences/unsubscribe', method: RequestMethod.GET },
    { path: 'v1/preferences/unsubscribe', method: RequestMethod.POST },
    { path: 'api/v1/preferences/unsubscribe', method: RequestMethod.GET },
    { path: 'api/v1/preferences/unsubscribe', method: RequestMethod.POST },
  ];

  consumer
    .apply(RequestIdMiddleware, TimezoneMiddleware)
    .exclude(
      ...pubSubExclusions,
      ...swaggerExclusions,
      ...browserExclusions,
      ...internalJobExclusions,
      ...webhookExclusions,
      ...healthExclusions,
      ...publicPreferencesExclusions,
    )
    .forRoutes('*');
}
