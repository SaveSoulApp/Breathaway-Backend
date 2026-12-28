import * as Handlebars from 'handlebars';

import { registerNotificationHandlebarsHelpers } from '../handlebars.helpers';

describe('handlebars.helpers', () => {
  beforeAll(() => {
    registerNotificationHandlebarsHelpers();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('comparison helpers (gt, gte, lt, lte, eq)', () => {
    it('evaluates gt, gte, lt, and lte numerically', () => {
      // Arrange
      const tpl = Handlebars.compile(
        '{{gt a b}}|{{gte a c}}|{{lt b a}}|{{lte c a}}',
      );

      // Act
      const output = tpl({ a: 5, b: 3, c: 5 });

      // Assert
      expect(output).toBe('true|true|true|true');
    });

    it('evaluates eq for strict equality, numeric strings, and falsy edge cases', () => {
      // Arrange
      const tpl = Handlebars.compile(
        '{{eq s1 s2}}|{{eq n sNum}}|{{eq bool empty}}|{{eq nullish zero}}',
      );

      // Act
      const output = tpl({
        s1: 'abc',
        s2: 'abc',
        n: 10,
        sNum: '10',
        bool: false,
        empty: '',
        nullish: null,
        zero: 0,
      });

      // Assert
      expect(output).toBe('true|true|false|false');
    });
  });

  describe('pluralize helper', () => {
    it('returns singular when count is 1 and plural otherwise', () => {
      // Arrange
      const tpl = Handlebars.compile(
        '{{pluralize c1 "like" "likes"}}|{{pluralize c2 "like" "likes"}}|{{pluralize c0 "like" "likes"}}',
      );

      // Act
      const output = tpl({ c1: 1, c2: 2, c0: 0 });

      // Assert
      expect(output).toBe('like|likes|likes');
    });
  });

  describe('absoluteUrl helper', () => {
    it('resolves relative paths, trims trailing slash on baseUrl, and preserves full URLs', () => {
      // Arrange
      const tpl = Handlebars.compile(
        '{{absoluteUrl p1 base}}|{{absoluteUrl p2 base}}|{{absoluteUrl full base}}|{{absoluteUrl p1 ""}}|{{absoluteUrl missing base}}',
      );

      // Act
      const output = tpl({
        p1: '/credits',
        p2: 'matches',
        full: 'https://cdn.breathaway.app/img.png',
        base: 'https://breathaway.app/',
        missing: undefined,
      });

      // Assert
      expect(output).toBe(
        'https://breathaway.app/credits|https://breathaway.app/matches|https://cdn.breathaway.app/img.png|/credits|',
      );
    });
  });
});
