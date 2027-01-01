import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

import { isDocumentationPath } from './swagger.constants';

/**
 * Strict Content Security Policy (CSP) directives enforced on standard REST API endpoints (SEC-08).
 *
 * REST API responses serve raw JSON and must never be framed or execute scripts, styles,
 * or plugins in browser contexts.
 *
 * - `default-src 'none'`: Blocks all loading of external assets (scripts, styles, images, fonts).
 * - `frame-ancestors 'none'`: Prevents clickjacking and unauthorized embedding in frames/iframes.
 * - `base-uri 'none'`: Disallows document base URI manipulation.
 * - `form-action 'none'`: Disallows form submissions.
 */
export const API_CSP_DIRECTIVES = {
  defaultSrc: ["'none'"],
  frameAncestors: ["'none'"],
  baseUri: ["'none'"],
  formAction: ["'none'"],
  scriptSrc: null,
  scriptSrcAttr: null,
  styleSrc: null,
  imgSrc: null,
  fontSrc: null,
  objectSrc: null,
  upgradeInsecureRequests: null,
};

/**
 * Strict Content Security Policy (CSP) directives for the public HTML unsubscribe
 * confirmation page. Allows inline `<style>` tags for self-contained styling while
 * blocking scripts, frames, external assets, base-URI overrides, and form actions.
 */
export const UNSUBSCRIBE_HTML_CSP_DIRECTIVES = {
  defaultSrc: ["'none'"],
  styleSrc: ["'unsafe-inline'"],
  scriptSrc: ["'none'"],
  frameAncestors: ["'none'"],
  baseUri: ["'none'"],
  formAction: ["'none'"],
  objectSrc: ["'none'"],
  upgradeInsecureRequests: null,
};

/**
 * Determines whether a request URL targets the public email unsubscribe endpoint
 * which may serve a styled HTML confirmation page to browser clients.
 */
export function isPublicUnsubscribePath(urlOrPath?: string | null): boolean {
  if (!urlOrPath) return false;

  const rawPath = urlOrPath.split('?')[0].split('#')[0];
  const collapsed = rawPath.replace(/\/{2,}/g, '/').toLowerCase();
  const pathname =
    collapsed.length > 1 && collapsed.endsWith('/')
      ? collapsed.slice(0, -1)
      : collapsed;

  return (
    pathname === '/api/v1/preferences/unsubscribe' ||
    pathname === '/v1/preferences/unsubscribe' ||
    pathname === '/preferences/unsubscribe'
  );
}

/**
 * Creates route-scoped security middleware using Helmet.
 *
 * Enforces standard security headers globally (nosniff, HSTS, cross-origin resource policies, etc.),
 * while scoping the strict Content Security Policy (CSP) to API endpoints only.
 * Documentation subpaths (Swagger UI, ReDoc, Docusaurus) are exempted from the strict CSP
 * to allow their required UI bundles, fonts, and inline assets to render correctly.
 *
 * @returns An Express RequestHandler composing base Helmet headers and route-scoped CSP.
 */
export function createSecurityMiddleware(): RequestHandler {
  const baseHelmet = helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  const apiCsp = helmet.contentSecurityPolicy({
    directives: API_CSP_DIRECTIVES,
  });

  const unsubscribeHtmlCsp = helmet.contentSecurityPolicy({
    directives: UNSUBSCRIBE_HTML_CSP_DIRECTIVES,
  });

  return (req, res, next) => {
    baseHelmet(req, res, (err?: unknown) => {
      if (err) {
        return next(err);
      }

      const targetUrl = req.originalUrl || req.url || '';
      if (isDocumentationPath(targetUrl)) {
        return next();
      }

      if (isPublicUnsubscribePath(targetUrl)) {
        return unsubscribeHtmlCsp(req, res, next);
      }

      return apiCsp(req, res, next);
    });
  };
}

/**
 * Configures HTTP security headers and reverse proxy trust on the NestJS Express application.
 *
 * 1. Sets reverse proxy trust to a bounded hop count (default `1` for Cloud Run GFE, or `TRUST_PROXY_HOPS`)
 *    instead of `trust proxy: true`, preventing arbitrary client-supplied `X-Forwarded-For` spoofing.
 * 2. Applies route-scoped Helmet middleware with strict CSP for APIs and relaxed rules for docs (SEC-08).
 *
 * @param app - The NestExpressApplication instance.
 * @param configService - Optional ConfigService used to resolve `TRUST_PROXY_HOPS`.
 */
export function configureSecurity(
  app: NestExpressApplication,
  configService?: ConfigService,
): void {
  const trustProxyHops = configService?.get<number>('TRUST_PROXY_HOPS', 1) ?? 1;
  app.set('trust proxy', trustProxyHops);

  app.use(createSecurityMiddleware());
}
