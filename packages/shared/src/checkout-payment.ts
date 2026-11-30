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
 */
export function manualCodPercentageDepositMinor(qualifyingMinor: number, percent: number, incrementMinor: number): number {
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
