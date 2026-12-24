import { IdentityType } from '@prisma/client';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

export const MAX_MASKED_HINT_REVEALED_CHARS = 3;
export const MIN_MASKED_HINT_LENGTH = 5;
export const MAX_MASKED_HINT_EXPOSURE_RATIO = 0.4;
export const MASKED_HINT_CHAR = 'X';

export const SUPPORTED_HINT_IDENTITY_TYPES: ReadonlySet<IdentityType> = new Set(
  [IdentityType.PHONE, IdentityType.INSTAGRAM],
);

export type MaskedHintValidationResult =
  | { valid: true; maskedHint: string; revealedCount: number }
  | { valid: false; reason: string };

interface MaskableTarget {
  maskable: string;
  countryCallingCode?: string;
}

/**
 * Extracts the canonical maskable string for a supported identity type.
 *
 * - `PHONE`: extracts the national/subscriber digits (without `+` or country code)
 *   so users do not spend reveal slots on the country prefix.
 * - `INSTAGRAM`: strips any leading `@` and lowercases the handle.
 */
export function extractCanonicalMaskableValue(
  type: IdentityType,
  rawPublicValue: string,
): string | null {
  return extractMaskableTarget(type, rawPublicValue)?.maskable ?? null;
}

function extractMaskableTarget(
  type: IdentityType,
  rawPublicValue: string,
): MaskableTarget | null {
  const trimmed = rawPublicValue.trim();
  if (!trimmed) {
    return null;
  }

  if (type === IdentityType.PHONE) {
    const parsed = parseNormalizedPhone(trimmed);
    if (!parsed?.nationalNumber) {
      return null;
    }
    return {
      maskable: parsed.nationalNumber,
      countryCallingCode: parsed.countryCallingCode || undefined,
    };
  }

  if (type === IdentityType.INSTAGRAM) {
    const normalized = trimmed.replace(/^@+/, '').toLowerCase();
    return normalized.length > 0 ? { maskable: normalized } : null;
  }

  return null;
}

/**
 * Computes the maximum number of characters/digits that may be revealed for
 * a maskable value of the given length without overexposing the identity.
 */
export function getMaxAllowedRevealedCount(length: number): number {
  if (length < MIN_MASKED_HINT_LENGTH) {
    return 0;
  }
  return Math.min(
    MAX_MASKED_HINT_REVEALED_CHARS,
    Math.floor(length * MAX_MASKED_HINT_EXPOSURE_RATIO),
  );
}

/**
 * Validates `revealedIndices` against the canonical maskable value and builds
 * the masked hint string server-side using `X` to avoid WhatsApp
 * bold-markdown (`*`) collisions.
 */
export function buildMaskedIdentityHint(
  type: IdentityType,
  rawPublicValue: string,
  revealedIndices: number[],
): MaskedHintValidationResult {
  if (!SUPPORTED_HINT_IDENTITY_TYPES.has(type)) {
    return {
      valid: false,
      reason: `Masked identity hints are only supported for PHONE and INSTAGRAM identities`,
    };
  }

  const target = extractMaskableTarget(type, rawPublicValue);
  if (!target) {
    return {
      valid: false,
      reason: 'Unable to extract a valid maskable value from the identity',
    };
  }
  const { maskable, countryCallingCode } = target;

  const maxAllowed = getMaxAllowedRevealedCount(maskable.length);
  if (maxAllowed < 1) {
    return {
      valid: false,
      reason: `Identity value must be at least ${MIN_MASKED_HINT_LENGTH} characters to safely mask`,
    };
  }

  if (!Array.isArray(revealedIndices) || revealedIndices.length === 0) {
    return {
      valid: false,
      reason: 'At least 1 revealed index must be provided',
    };
  }

  if (revealedIndices.length > maxAllowed) {
    return {
      valid: false,
      reason: `At most ${maxAllowed} positions may be revealed for an identity of length ${maskable.length}`,
    };
  }

  const uniqueIndices = new Set<number>();
  for (const idx of revealedIndices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= maskable.length) {
      return {
        valid: false,
        reason: `Revealed index ${idx} is out of bounds for identity length ${maskable.length}`,
      };
    }
    if (uniqueIndices.has(idx)) {
      return {
        valid: false,
        reason: `Duplicate revealed index ${idx} is not allowed`,
      };
    }
    uniqueIndices.add(idx);
  }

  const maskedChars = Array.from(maskable, (ch, idx) =>
    uniqueIndices.has(idx) ? ch : MASKED_HINT_CHAR,
  ).join('');

  const formattedHint = formatMaskedHint(type, countryCallingCode, maskedChars);

  return {
    valid: true,
    maskedHint: formattedHint,
    revealedCount: uniqueIndices.size,
  };
}

function formatMaskedHint(
  type: IdentityType,
  countryCallingCode: string | undefined,
  maskedChars: string,
): string {
  if (type === IdentityType.INSTAGRAM) {
    return `@${maskedChars}`;
  }

  if (type === IdentityType.PHONE && countryCallingCode) {
    return `${countryCallingCode}${maskedChars}`;
  }

  return maskedChars;
}

/**
 * Parses a raw phone value using libphonenumber-js, restoring the leading `+`
 * when given bare E.164 digits (7-15 digits, as stored in encrypted Identity rows).
 */
function parseNormalizedPhone(rawPublicValue: string) {
  const trimmed = rawPublicValue.trim();
  if (!trimmed) {
    return null;
  }

  const candidate = /^\d{7,15}$/.test(trimmed) ? `+${trimmed}` : trimmed;
  try {
    return parsePhoneNumberWithError(candidate);
  } catch {
    return null;
  }
}
