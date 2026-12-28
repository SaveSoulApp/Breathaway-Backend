import {
  buildOtpAuthUri,
  decodeBase32,
  generateBackupCodes,
  generateBase32Secret,
  generateTotpCode,
  normalizeBackupCode,
  verifyTotpCode,
} from '../utils/totp.utils';

describe('totp.utils', () => {
  it('generates and decodes a 20-byte Base32 secret', () => {
    const secret = generateBase32Secret(20);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const decoded = decodeBase32(secret);
    expect(decoded.length).toBe(20);
  });

  it('matches RFC 6238 SHA-1 test vector for ASCII secret "12345678901234567890"', () => {
    // Base32("12345678901234567890") = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    // At epoch = 59s -> step = 1 -> RFC 4226/6238 SHA1 8-digit 94287082 -> 6-digit 287082
    expect(generateTotpCode(rfcSecret, 1)).toBe('287082');
    // At epoch = 1111111109s -> step = 37037036 -> 8-digit 07081804 -> 6-digit 081804
    expect(generateTotpCode(rfcSecret, 37037036)).toBe('081804');
  });

  it('verifies a code within ±1 window step and rejects outside window', () => {
    const secret = generateBase32Secret(20);
    const nowMs = 1_750_000_000_000;
    const currentStep = Math.floor(nowMs / 1000 / 30);

    const prevCode = generateTotpCode(secret, currentStep - 1);
    const currCode = generateTotpCode(secret, currentStep);
    const nextCode = generateTotpCode(secret, currentStep + 1);
    const staleCode = generateTotpCode(secret, currentStep - 2);

    expect(verifyTotpCode(secret, prevCode, nowMs, 1)).toBe(
      BigInt(currentStep - 1),
    );
    expect(verifyTotpCode(secret, currCode, nowMs, 1)).toBe(
      BigInt(currentStep),
    );
    expect(verifyTotpCode(secret, nextCode, nowMs, 1)).toBe(
      BigInt(currentStep + 1),
    );
    expect(verifyTotpCode(secret, staleCode, nowMs, 1)).toBeNull();
    expect(verifyTotpCode(secret, '12345', nowMs, 1)).toBeNull();
  });

  it('builds a valid otpauth URI', () => {
    const uri = buildOtpAuthUri(
      'BreathAway Admin',
      'mohit@breathaway.app',
      'JBSWY3DPEHPK3PXP',
    );
    expect(uri).toBe(
      'otpauth://totp/BreathAway%20Admin:mohit%40breathaway.app?secret=JBSWY3DPEHPK3PXP&issuer=BreathAway%20Admin&algorithm=SHA1&digits=6&period=30',
    );
  });

  it('generates and normalizes formatted backup codes', () => {
    const codes = generateBackupCodes(8);
    expect(codes).toHaveLength(8);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(normalizeBackupCode(` ${code.toLowerCase()} `)).toBe(
        code.replace('-', ''),
      );
    }
  });
});
