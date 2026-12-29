import {
  computePromotionalPricing,
  isRouteEligibleForAmount,
} from './pricing.utils';

describe('pricing.utils', () => {
  describe('computePromotionalPricing', () => {
    it('should compute regular pricing when no promotional discount is configured', () => {
      // Arrange
      const now = new Date('2026-12-29T12:00:00Z');

      // Act
      const result = computePromotionalPricing({ originalPrice: 5.99 }, now);

      // Assert
      expect(result).toEqual({
        originalPrice: 5.99,
        discountedPrice: null,
        effectivePrice: 5.99,
        isDiscountActive: false,
        discountPercentage: undefined,
        savingsAmount: undefined,
        amountInSmallestUnit: 599,
        originalAmountInSmallestUnit: 599,
        discountAmountInSmallestUnit: 0,
      });
    });

    it('should apply active promotional discount and compute percentage, savings, and smallest-unit amounts', () => {
      // Arrange
      const now = new Date('2026-12-29T12:00:00Z');
      const past = new Date('2026-12-28T00:00:00Z');
      const future = new Date('2026-12-30T00:00:00Z');

      // Act
      const result = computePromotionalPricing(
        {
          originalPrice: 399,
          discountedPrice: 299,
          discountStartsAt: past,
          discountEndsAt: future,
        },
        now,
      );

      // Assert
      expect(result).toEqual({
        originalPrice: 399,
        discountedPrice: 299,
        effectivePrice: 299,
        isDiscountActive: true,
        discountPercentage: 25,
        savingsAmount: 100,
        amountInSmallestUnit: 29900,
        originalAmountInSmallestUnit: 39900,
        discountAmountInSmallestUnit: 10000,
      });
    });

    it('should ignore expired promotional discounts', () => {
      // Arrange
      const now = new Date('2026-12-29T12:00:00Z');
      const pastStart = new Date('2026-12-20T00:00:00Z');
      const pastEnd = new Date('2026-12-25T00:00:00Z');

      // Act
      const result = computePromotionalPricing(
        {
          originalPrice: 399,
          discountedPrice: 299,
          discountStartsAt: pastStart,
          discountEndsAt: pastEnd,
        },
        now,
      );

      // Assert
      expect(result.isDiscountActive).toBe(false);
      expect(result.effectivePrice).toBe(399);
      expect(result.amountInSmallestUnit).toBe(39900);
      expect(result.discountPercentage).toBeUndefined();
      expect(result.savingsAmount).toBeUndefined();
    });
  });

  describe('isRouteEligibleForAmount', () => {
    it('should allow any amount when minAmount and maxAmount are null or undefined', () => {
      // Arrange & Act & Assert
      expect(
        isRouteEligibleForAmount({ minAmount: null, maxAmount: null }, 599),
      ).toBe(true);
      expect(isRouteEligibleForAmount({}, 599)).toBe(true);
    });

    it('should enforce inclusive minAmount and maxAmount bounds', () => {
      // Arrange
      const route = { minAmount: 100, maxAmount: 500 };

      // Act & Assert
      expect(isRouteEligibleForAmount(route, 99)).toBe(false);
      expect(isRouteEligibleForAmount(route, 100)).toBe(true);
      expect(isRouteEligibleForAmount(route, 500)).toBe(true);
      expect(isRouteEligibleForAmount(route, 501)).toBe(false);
    });
  });
});
