import {
  formatE164FromDigits,
  normalizeDialingPrefix,
  resolveCallingCodeFromIso,
} from '../../utils/phone.utils';

describe('Phone Utilities', () => {
  describe('resolveCallingCodeFromIso', () => {
    it('resolves numeric calling codes for valid ISO alpha-2 codes', () => {
      expect(resolveCallingCodeFromIso('IN')).toBe('91');
      expect(resolveCallingCodeFromIso('us')).toBe('1');
      expect(resolveCallingCodeFromIso('GB')).toBe('44');
    });

    it('returns null for missing or invalid ISO codes', () => {
      expect(resolveCallingCodeFromIso(undefined)).toBeNull();
      expect(resolveCallingCodeFromIso('')).toBeNull();
      expect(resolveCallingCodeFromIso('ZZ')).toBeNull();
    });
  });

  describe('normalizeDialingPrefix', () => {
    it('adds + prefix when omitted and trims whitespace', () => {
      expect(normalizeDialingPrefix('91')).toBe('+91');
      expect(normalizeDialingPrefix(' +1 ')).toBe('+1');
      expect(normalizeDialingPrefix('   ')).toBeUndefined();
      expect(normalizeDialingPrefix(undefined)).toBeUndefined();
    });
  });

  describe('formatE164FromDigits', () => {
    it('formats digits-only strings with leading + and preserves existing +', () => {
      expect(formatE164FromDigits('919876543210')).toBe('+919876543210');
      expect(formatE164FromDigits('+14155552671')).toBe('+14155552671');
      expect(formatE164FromDigits('  ')).toBeNull();
      expect(formatE164FromDigits(null)).toBeNull();
    });
  });
});
