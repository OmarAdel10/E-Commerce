import { allowsCashOnDelivery, type FulfillmentType } from "./fulfilment";

/** The buyer-visible split of a manual cash-on-delivery deposit quote. */
export interface ManualCodDepositQuote {
  depositMinor: number;
  balanceMinor: number;
  /** The merchant's deposit instructions as reviewed in the quote (may be null). */
  instructions: string | null;
}

/**
 * The buyer-facing deposit instructions are snapshotted on every payment plan
 * and travel in the quote fingerprint, so their size is bounded.
 */
export const COD_DEPOSIT_INSTRUCTIONS_MAX_LENGTH = 2000;

/** The reviewed terms used to fingerprint the quote and prepare its order. */
export interface ManualCodDepositTerms extends ManualCodDepositQuote {
  percent: number | null;
  instructions: string | null;
  /** The originally configured deposit amount before capping, for auditability. */
  originalAmountMinor: number;
  /** The qualifying merchandise the deposit was priced from, in minor units. */
  qualifyingMerchandiseMinor: number;
  /** The products that contributed to the qualifying merchandise, in cart order. */
  qualifyingProductIds: string[];
}

/**
 * The authoritative identity of the reviewed deposit terms.
 *
 * A quote fingerprint must cover everything the buyer's money depends on: the
 * deposit collected now, the balance collected on delivery, the percentage the
 * merchant configured, the instructions, the configured amount before the cap,
 * the qualifying merchandise the deposit was priced from and the products that
 * qualified. Without the basis, a policy change that keeps the same amount
 * (an equal-value required/exempt swap) would let a stale quote through.
 *
 * The qualifying product ids are sorted: their cart order is not a
 * buyer-visible fact, so the same basis always hashes the same way.
 */
export function manualCodDepositFingerprintIdentity(
  terms: ManualCodDepositTerms,
): readonly (string | number | null | readonly string[])[] {
  return [
    terms.depositMinor,
    terms.balanceMinor,
    terms.percent,
    terms.instructions,
    terms.originalAmountMinor,
    terms.qualifyingMerchandiseMinor,
    [...terms.qualifyingProductIds].sort(),
  ];
}

/**
 * The percentage-mode deposit for one order, in minor units.
 *
 * The percentage is a share of the qualifying merchandise, so the first
 * argument is that value: it is never the order total. The result is rounded
 * up to the pricing increment and always leaves a positive balance for the
 * courier to collect.
 *
 * Supported input domain: a whole amount of minor units for the qualifying
 * value (a safe integer), a percentage between 0 and 100, and a whole amount
 * of minor units for the increment (a safe integer; an increment of 0 means no
 * rounding beyond minor units). Anything else is invalid financial input and
 * fails closed with a `RangeError`.
 *
 * No qualifying merchandise is not a share of anything: it returns 0, which
 * the deposit decision reads as an ordinary cash-on-delivery order.
 */
export function manualCodPercentageDepositMinor(qualifyingMinor: number, percent: number, incrementMinor: number): number {
  if (!Number.isSafeInteger(qualifyingMinor) || qualifyingMinor < 0) {
    throw new RangeError("The qualifying merchandise value must be a safe, non-negative integer amount of minor units.");
  }
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new RangeError("The deposit percentage must be a number between 0 and 100.");
  }
  if (!Number.isSafeInteger(incrementMinor) || incrementMinor < 0) {
    throw new RangeError("The currency increment must be a safe, non-negative integer amount of minor units.");
  }
  // Nothing to take a share of: the deposit is zero, never a negative amount.
  if (qualifyingMinor === 0) return 0;
  const step = Math.max(1, incrementMinor);
  // The share keeps the exact percentage arithmetic while the product stays
  // inside the safe integer range, and falls back to the scaled share when the
  // product would overflow it.
  const product = qualifyingMinor * percent;
  const share = Number.isSafeInteger(product) ? product / 100 : (qualifyingMinor * (percent / 100));
  const rounded = Math.ceil(share / step) * step;
  if (!Number.isSafeInteger(rounded)) {
    throw new RangeError("The deposit amount is too large to be represented in minor units.");
  }
  return rounded >= qualifyingMinor ? rounded - step : rounded;
}

/**
 * Whether an order takes the store's deposit plan: the advance online now and
 * the rest in cash on delivery. The rest is cash, so the plan applies only
 * where cash fits every line (`allowsCashOnDelivery`): an order with a
 * download or a gift card is paid in full online and delivers them at once,
 * never waiting for a courier to collect a balance. Amounts must use the same
 * currency/unit; gift-card and foreign-currency flows disable deposits before
 * calling.
 */
export function isDepositPaymentRequired(
  config: { partialPaymentEnabled: boolean; partialPaymentAmount: number },
  totalAmount: number,
  /** The order's line types (`fulfillmentType`; null: a physical line before its delivery method). */
  lineTypes: readonly (FulfillmentType | null)[],
): boolean {
  const deposit = Number(config.partialPaymentAmount);
  return config.partialPaymentEnabled && allowsCashOnDelivery(lineTypes)
    && Number.isFinite(deposit) && deposit > 0 && deposit < totalAmount;
}
