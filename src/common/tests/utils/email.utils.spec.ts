import { maskEmail } from '@common/utils/email.utils';

describe('email.utils', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('maskEmail', () => {
    it('masks a standard email keeping first and last character of local part', () => {
      // Arrange
      const email = 'ops@breathaway.app';

      // Act
      const result = maskEmail(email);

      // Assert
      expect(result).toBe('o••••s@breathaway.app');
    });

    it('masks a two-character local part keeping both characters around bullets', () => {
      // Arrange
      const email = 'ab@breathaway.app';

      // Act
      const result = maskEmail(email);

      // Assert
      expect(result).toBe('a••••b@breathaway.app');
    });

    it('masks a single-character local part completely', () => {
      // Arrange
      const email = 'a@breathaway.app';

      // Act
      const result = maskEmail(email);

      // Assert
      expect(result).toBe('••••@breathaway.app');
    });

    it('trims surrounding whitespace before masking', () => {
      // Arrange
      const email = '  alice@breathaway.app  ';

      // Act
      const result = maskEmail(email);

      // Assert
      expect(result).toBe('a••••e@breathaway.app');
    });

    it('returns fallback mask for null, undefined, empty string, or missing domain', () => {
      // Arrange & Act & Assert
      expect(maskEmail(null)).toBe('••••');
      expect(maskEmail(undefined)).toBe('••••');
      expect(maskEmail('')).toBe('••••');
      expect(maskEmail('invalid-email')).toBe('••••');
    });
  });
});
