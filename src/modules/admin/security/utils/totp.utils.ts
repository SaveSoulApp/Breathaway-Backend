import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1;
export const BACKUP_CODE_COUNT = 8;

/**
 * Generates a cryptographically random Base32-encoded TOTP secret (160-bit default).
 */
export function generateBase32Secret(byteLength = 20): string {
  const bytes = randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/**
 * Decodes an RFC 4648 Base32 string (case-insensitive, ignoring spaces and `=` padding).
 */
export function decodeBase32(base32: string): Buffer {
  const normalized = base32.toUpperCase().replace(/[\s=]+/g, '');
  if (!normalized) {
    throw new Error('Empty Base32 secret');
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of normalized) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${char}`);
    }
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Computes an RFC 6238 6-digit TOTP code for a specific integer time step.
 */
export function generateTotpCode(
  secretBase32: string,
  timeStep: number | bigint,
): string {
  const key = decodeBase32(secretBase32);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(timeStep), 0);

  const hmac = createHmac('sha1', key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;

  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % 10 ** TOTP_DIGITS;
  return otp.toString().padStart(TOTP_DIGITS, '0');
}

/**
 * Verifies a 6-digit TOTP candidate within `[-window, +window]` 30-second steps.
 * Returns the matched `BigInt` time-step counter on success, or `null` on mismatch.
 */
export function verifyTotpCode(
  secretBase32: string,
  candidate: string,
  nowMs: number = Date.now(),
  window: number = TOTP_WINDOW_STEPS,
): bigint | null {
  const trimmed = candidate.trim();
  if (!/^\d{6}$/.test(trimmed)) {
    return null;
  }

  const candidateBuf = Buffer.from(trimmed, 'utf8');
  const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  let matchedStep: bigint | null = null;

  for (let offset = -window; offset <= window; offset++) {
    const step = BigInt(currentStep + offset);
    const expectedBuf = Buffer.from(
      generateTotpCode(secretBase32, step),
      'utf8',
    );
    if (
      expectedBuf.length === candidateBuf.length &&
      timingSafeEqual(expectedBuf, candidateBuf) &&
      matchedStep === null
    ) {
      matchedStep = step;
    }
  }

  return matchedStep;
}

/**
 * Builds a standard `otpauth://totp/...` URI compatible with Google Authenticator,
 * 1Password, Authy, and Apple Passwords.
 */
export function buildOtpAuthUri(
  issuer: string,
  accountName: string,
  secretBase32: string,
): string {
  const encodedIssuer = encodeURIComponent(issuer);
  const encodedAccount = encodeURIComponent(accountName);
  return `otpauth://totp/${encodedIssuer}:${encodedAccount}?secret=${secretBase32}&issuer=${encodedIssuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
}

/**
 * Generates high-entropy single-use recovery backup codes formatted as `XXXX-XXXX`.
 */
export function generateBackupCodes(
  count: number = BACKUP_CODE_COUNT,
): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += BACKUP_CODE_ALPHABET[randomInt(0, BACKUP_CODE_ALPHABET.length)];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

/**
 * Normalizes a backup code input by removing spaces/hyphens and uppercasing.
 */
export function normalizeBackupCode(raw: string): string {
  return raw
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}
