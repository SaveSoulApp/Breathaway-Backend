import * as Handlebars from 'handlebars';

/**
 * Registers custom Handlebars helpers for notifications (push, email, SMS).
 * Helpers registered:
 * - `gt`: Greater than comparison (a > b)
 * - `gte`: Greater than or equal (a >= b)
 * - `lt`: Less than comparison (a < b)
 * - `lte`: Less than or equal (a <= b)
 * - `eq`: Equality comparison (a === b or Number(a) === Number(b))
 * - `pluralize`: Pluralization helper (count === 1 ? singular : plural)
 * - `absoluteUrl`: Converts relative URL path to absolute URL using app base URL
 */
export function registerNotificationHandlebarsHelpers(): void {
  Handlebars.registerHelper(
    'gt',
    (a: unknown, b: unknown) => Number(a) > Number(b),
  );
  Handlebars.registerHelper(
    'gte',
    (a: unknown, b: unknown) => Number(a) >= Number(b),
  );
  Handlebars.registerHelper(
    'lt',
    (a: unknown, b: unknown) => Number(a) < Number(b),
  );
  Handlebars.registerHelper(
    'lte',
    (a: unknown, b: unknown) => Number(a) <= Number(b),
  );
  Handlebars.registerHelper('eq', (a: unknown, b: unknown) => {
    if (a === b) return true;
    if (
      a == null ||
      b == null ||
      typeof a === 'boolean' ||
      typeof b === 'boolean' ||
      a === '' ||
      b === ''
    ) {
      return false;
    }
    return Number(a) === Number(b);
  });
  Handlebars.registerHelper(
    'pluralize',
    (count: unknown, singular: string, plural: string) =>
      Number(count) === 1 ? singular : plural,
  );
  Handlebars.registerHelper('absoluteUrl', (url: unknown, baseUrl: unknown) => {
    if (typeof url !== 'string' || !url) return '';
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    const base = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
    if (!base) return url;
    const path = url.startsWith('/') ? url : `/${url}`;
    return `${base}${path}`;
  });
}

// Ensure helpers are registered immediately upon module import
registerNotificationHandlebarsHelpers();
