export interface PromotionalPriceInput {
  originalPrice: number | string | { toString(): string };
  discountedPrice?: number | string | { toString(): string } | null;
  discountStartsAt?: Date | string | null;
  discountEndsAt?: Date | string | null;
}

export interface ComputedPromotionalPricing {
  originalPrice: number;
  discountedPrice: number | null;
  effectivePrice: number;
  isDiscountActive: boolean;
  discountPercentage: number | undefined;
  savingsAmount: number | undefined;
  amountInSmallestUnit: number;
  originalAmountInSmallestUnit: number;
  discountAmountInSmallestUnit: number;
}

export interface AmountBoundedRoute {
  minAmount?: number | null;
  maxAmount?: number | null;
}

/**
 * Evaluates whether a promotional discount window is currently active and derives
 * display pricing fields alongside smallest-currency-unit integer amounts.
 */
export function computePromotionalPricing(
  price: PromotionalPriceInput,
  now: Date = new Date(),
): ComputedPromotionalPricing {
  const isDiscountActive = Boolean(
    price.discountedPrice !== null &&
    price.discountedPrice !== undefined &&
    price.discountStartsAt &&
    price.discountEndsAt &&
    now >= new Date(price.discountStartsAt) &&
    now <= new Date(price.discountEndsAt),
  );

  const originalPrice = Number(price.originalPrice);
  const discountedPrice =
    price.discountedPrice !== null && price.discountedPrice !== undefined
      ? Number(price.discountedPrice)
      : null;
  const effectivePrice =
    isDiscountActive && discountedPrice !== null
      ? discountedPrice
      : originalPrice;

  let discountPercentage: number | undefined;
  let savingsAmount: number | undefined;

  if (isDiscountActive && originalPrice > effectivePrice) {
    savingsAmount = Math.round((originalPrice - effectivePrice) * 100) / 100;
    discountPercentage = Math.round(
      ((originalPrice - effectivePrice) / originalPrice) * 100,
    );
  }

  const amountInSmallestUnit = Math.round(effectivePrice * 100);
  const originalAmountInSmallestUnit = Math.round(originalPrice * 100);
  const discountAmountInSmallestUnit = Math.max(
    0,
    originalAmountInSmallestUnit - amountInSmallestUnit,
  );

  return {
    originalPrice,
    discountedPrice,
    effectivePrice,
    isDiscountActive,
    discountPercentage,
    savingsAmount,
    amountInSmallestUnit,
    originalAmountInSmallestUnit,
    discountAmountInSmallestUnit,
  };
}

/**
 * Checks whether a payment gateway route's optional `minAmount` and `maxAmount`
 * bounds permit processing `amount` (in smallest currency unit).
 */
export function isRouteEligibleForAmount(
  route: AmountBoundedRoute,
  amount: number,
): boolean {
  if (
    route.minAmount !== undefined &&
    route.minAmount !== null &&
    amount < route.minAmount
  ) {
    return false;
  }
  if (
    route.maxAmount !== undefined &&
    route.maxAmount !== null &&
    amount > route.maxAmount
  ) {
    return false;
  }
  return true;
}
