import { allowsCashOnDelivery, type FulfillmentType } from "./fulfilment";

/** The buyer-visible split of a manual cash-on-delivery deposit quote. */
export interface ManualCodDepositQuote {
  depositMinor: number;
  balanceMinor: number;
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
}

/**
 * The percentage-mode deposit for one order, in minor units.
 *
 * The percentage is a share of the qualifying merchandise, so the first
 * argument is that value: it is never the order total. The result is rounded
 * up to the pricing increment and always leaves a positive balance for the
 * courier to collect.
 *
 * Supported input domain: a finite, non-negative qualifying value, a
 * percentage between 0 and 100, and a finite, non-negative increment (an
 * increment of 0 means no rounding beyond minor units). Anything else is
 * invalid financial input and fails closed with a `RangeError`.
 *
 * No qualifying merchandise is not a share of anything: it returns 0, which
 * the deposit decision reads as an ordinary cash-on-delivery order.
 */
export function manualCodPercentageDepositMinor(qualifyingMinor: number, percent: number, incrementMinor: number): number {
  if (!Number.isFinite(qualifyingMinor) || qualifyingMinor < 0) {
    throw new RangeError("The qualifying merchandise value must be finite and non-negative.");
  }
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new RangeError("The deposit percentage must be a number between 0 and 100.");
  }
  if (!Number.isFinite(incrementMinor) || incrementMinor < 0) {
    throw new RangeError("The currency increment must be a finite non-negative number.");
  }
  // Nothing to take a share of: the deposit is zero, never a negative amount.
  if (qualifyingMinor === 0) return 0;
  const step = Math.max(1, incrementMinor);
  const rounded = Math.ceil(qualifyingMinor * percent / 100 / step) * step;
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
