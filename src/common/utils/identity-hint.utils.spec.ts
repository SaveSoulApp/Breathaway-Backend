import { IdentityType } from '@prisma/client';

import {
  buildMaskedIdentityHint,
  extractCanonicalMaskableValue,
  getMaxAllowedRevealedCount,
} from './identity-hint.utils';

describe('identity-hint.utils', () => {
  describe('extractCanonicalMaskableValue', () => {
    it('should extract national digits for E.164 and digits-only PHONE numbers', () => {
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '+919876543210'),
      ).toBe('9876543210');
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '919876543210'),
      ).toBe('9876543210');
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '+14155552671'),
      ).toBe('4155552671');
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '14155552671'),
      ).toBe('4155552671');
    });

    it('should strip leading @ and lowercase INSTAGRAM handles', () => {
      expect(
        extractCanonicalMaskableValue(IdentityType.INSTAGRAM, '@John_Doe99'),
      ).toBe('john_doe99');
      expect(
        extractCanonicalMaskableValue(IdentityType.INSTAGRAM, 'alice.smith'),
      ).toBe('alice.smith');
    });

    it('should return null for unsupported types, malformed phones, or empty values', () => {
      expect(
        extractCanonicalMaskableValue(IdentityType.EMAIL, 'a@b.com'),
      ).toBeNull();
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, 'not-a-phone'),
      ).toBeNull();
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '123'),
      ).toBeNull();
      expect(
        extractCanonicalMaskableValue(IdentityType.PHONE, '   '),
      ).toBeNull();
    });
  });

  describe('getMaxAllowedRevealedCount', () => {
    it('should enforce minimum length and 40% exposure cap up to 3', () => {
      expect(getMaxAllowedRevealedCount(4)).toBe(0);
      expect(getMaxAllowedRevealedCount(5)).toBe(2);
      expect(getMaxAllowedRevealedCount(6)).toBe(2);
      expect(getMaxAllowedRevealedCount(7)).toBe(2);
      expect(getMaxAllowedRevealedCount(8)).toBe(3);
      expect(getMaxAllowedRevealedCount(10)).toBe(3);
    });
  });

  describe('buildMaskedIdentityHint', () => {
    it('should mask PHONE national digits with country calling code without + and X character', () => {
      // Arrange & Act
      const result = buildMaskedIdentityHint(
        IdentityType.PHONE,
        '+919876543210',
        [1, 5, 8],
      );

      // Assert
      expect(result).toEqual({
        valid: true,
        maskedHint: '91X8XXX4XX1X',
        revealedCount: 3,
      });
    });

    it('should format leading-digit PHONE hint like 91999XXXXXXX without + or space', () => {
      // Arrange & Act
      const result = buildMaskedIdentityHint(
        IdentityType.PHONE,
        '+919991234567',
        [0, 1, 2],
      );

      // Assert
      expect(result).toEqual({
        valid: true,
        maskedHint: '91999XXXXXXX',
        revealedCount: 3,
      });
    });

    it('should mask digits-only PHONE numbers (as stored encrypted) with country calling code without +', () => {
      // Arrange & Act
      const result = buildMaskedIdentityHint(
        IdentityType.PHONE,
        '919876543210',
        [1, 5, 8],
      );

      // Assert
      expect(result).toEqual({
        valid: true,
        maskedHint: '91X8XXX4XX1X',
        revealedCount: 3,
      });
    });

    it('should mask INSTAGRAM handle with @ prefix and X character', () => {
      // Arrange & Act
      const result = buildMaskedIdentityHint(
        IdentityType.INSTAGRAM,
        '@John_Doe99',
        [0, 5, 9],
      );

      // Assert
      expect(result).toEqual({
        valid: true,
        maskedHint: '@jXXXXdXXX9',
        revealedCount: 3,
      });
    });

    it('should reject overexposure on short INSTAGRAM handles', () => {
      // Arrange & Act
      const result = buildMaskedIdentityHint(
        IdentityType.INSTAGRAM,
        '@alex',
        [0, 1],
      );

      // Assert
      expect(result.valid).toBe(false);
    });

    it('should reject revealing more than 2 chars on a 6-char INSTAGRAM handle', () => {
      const result = buildMaskedIdentityHint(
        IdentityType.INSTAGRAM,
        '@abcdef',
        [0, 2, 4],
      );

      expect(result.valid).toBe(false);
    });

    it('should reject duplicate or out-of-bounds indices', () => {
      expect(
        buildMaskedIdentityHint(IdentityType.PHONE, '+919876543210', [1, 1])
          .valid,
      ).toBe(false);
      expect(
        buildMaskedIdentityHint(IdentityType.PHONE, '+919876543210', [10])
          .valid,
      ).toBe(false);
      expect(
        buildMaskedIdentityHint(IdentityType.PHONE, '+919876543210', [-1])
          .valid,
      ).toBe(false);
    });

    it('should reject unsupported identity types like EMAIL', () => {
      const result = buildMaskedIdentityHint(
        IdentityType.EMAIL,
        'user@example.com',
        [0, 2],
      );
      expect(result.valid).toBe(false);
    });
  });
});
