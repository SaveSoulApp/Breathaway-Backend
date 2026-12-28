import {
  type CountryCode,
  getCountryCallingCode,
  isValidPhoneNumber,
  parsePhoneNumberWithError,
} from 'libphonenumber-js';

/**
 * Extracts the ISO 3166-1 alpha-2 country code from a phone number in E.164 format.
 *
 * Uses `libphonenumber-js` to parse the number and resolve the originating country.
 * All auth phone numbers in this application are guaranteed to be in E.164 format
 * (e.g., `+919876543210` for India, `+14155552671` for the US) by Firebase Auth.
 *
 * Returns `null` when:
 * - The input is not a structurally valid E.164 number.
 * - The library cannot map the dial prefix to a unique country
 *   (rare edge case for shared dial codes like `+1` — resolved unambiguously for
 *   full numbers in practice, but null-safe guards are applied anyway).
 *
 * Callers should treat a `null` return as "country unknown" and apply a
 * configured default downstream (e.g., when serving pricing to email-only users).
 *
 * @param e164Phone - Phone number in E.164 format (must include the `+` prefix).
 * @returns Two-letter ISO 3166-1 alpha-2 country code (e.g., `"IN"`, `"US"`, `"GB"`), or `null`.
 *
 * @example
 * extractCountryCodeFromPhone('+919876543210'); // → 'IN'
 * extractCountryCodeFromPhone('+14155552671');  // → 'US'
 * extractCountryCodeFromPhone('+447911123456'); // → 'GB'
 * extractCountryCodeFromPhone('invalid');       // → null
 */
export function extractCountryCodeFromPhone(e164Phone: string): string | null {
  try {
    if (!isValidPhoneNumber(e164Phone)) return null;
    return parsePhoneNumberWithError(e164Phone).country ?? null;
  } catch {
    // libphonenumber-js throws on structurally broken input (e.g., empty string).
    return null;
  }
}

/**
 * Masks a phone number for safe structured logging and PII protection.
 * Preserves country/area prefix and the last 3-4 digits while obfuscating the rest.
 *
 * @param phone - Raw or formatted phone number string.
 * @returns Masked phone representation (e.g. `"+91****3210"` or `"91****3210"`).
 *
 * @example
 * maskPhoneNumber('+919876543210'); // → '+91****3210'
 * maskPhoneNumber('919876543210');  // → '91****3210'
 * maskPhoneNumber('1234');          // → '****'
 * maskPhoneNumber(null);            // → '***'
 */
export function maskPhoneNumber(phone?: string | null): string {
  if (!phone || phone.trim() === '') {
    return '***';
  }

  const trimmed = phone.trim();
  if (trimmed.length <= 6) {
    return '****';
  }

  const prefixLength = trimmed.startsWith('+') ? 3 : 2;
  const suffixLength = 4;

  return `${trimmed.slice(0, prefixLength)}****${trimmed.slice(-suffixLength)}`;
}

/**
 * Resolves the numeric country calling code (without leading `+`) for an
 * ISO 3166-1 alpha-2 country code (e.g., `"IN"` → `"91"`, `"US"` → `"1"`).
 *
 * @param countryCode - Two-letter ISO 3166-1 alpha-2 country code.
 * @returns Calling code digits, or `null` when the country code is invalid or omitted.
 */
export function resolveCallingCodeFromIso(
  countryCode?: string | null,
): string | null {
  if (!countryCode || !countryCode.trim()) {
    return null;
  }
  try {
    return getCountryCallingCode(
      countryCode.trim().toUpperCase() as CountryCode,
    );
  } catch {
    return null;
  }
}

/**
 * Normalizes a dialing prefix (e.g., `"91"` or `"+91"`) to a `+`-prefixed string.
 *
 * @param dialingCode - Raw numeric or `+`-prefixed dialing code.
 * @returns Normalized `+`-prefixed dialing code, or `undefined` when blank.
 */
export function normalizeDialingPrefix(
  dialingCode?: string | null,
): string | undefined {
  const trimmed = dialingCode?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
}

/**
 * Formats a normalized digits-only or `+`-prefixed phone value for E.164 display.
 *
 * @param raw - Raw decrypted phone string.
 * @returns E.164 formatted string (e.g., `"+919876543210"`), or `null` when blank.
 */
export function formatE164FromDigits(raw?: string | null): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('+')) {
    return trimmed;
  }
  return /^\d+$/.test(trimmed) ? `+${trimmed}` : trimmed;
}
