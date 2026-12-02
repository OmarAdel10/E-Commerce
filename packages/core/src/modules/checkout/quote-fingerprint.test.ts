import { describe, expect, it } from "vitest";
import type { TaxQuote } from "@scalius/core/modules/tax/browser";
import type { ManualCodDepositTerms } from "@scalius/shared/checkout-payment";
import { buildStorefrontCheckoutQuoteFingerprint } from "./quote-fingerprint";

const quote = {
  calculationVersion: "tax-v1",
  settingsVersion: 7,
  currencyCode: "BDT",
  decimalPlaces: 2,
  destination: { countryCode: "BD" },
  subtotalMinor: 30000,
  shippingMinor: 6000,
  discountMinor: 0,
  taxMinor: 0,
  totalMinor: 36000,
  lines: [],
} as unknown as TaxQuote;

const terms: ManualCodDepositTerms = {
  depositMinor: 5000,
  balanceMinor: 31000,
  percent: null,
  instructions: "Pay on delivery",
  originalAmountMinor: 5000,
  qualifyingMerchandiseMinor: 30000,
  qualifyingProductIds: ["p_mug"],
};

function fingerprint(manualCodDeposit: ManualCodDepositTerms | null): Promise<string> {
  return buildStorefrontCheckoutQuoteFingerprint(quote, null, [], {}, manualCodDeposit);
}

describe("buildStorefrontCheckoutQuoteFingerprint", () => {
  it("keeps the same fingerprint for the same deposit terms", async () => {
    expect(await fingerprint(terms)).toBe(await fingerprint({ ...terms }));
  });

  it("rejects a quote when the qualifying merchandise changes", async () => {
    // The basis the deposit was priced from is part of the reviewed terms.
    expect(await fingerprint({ ...terms, qualifyingMerchandiseMinor: 30500 })).not.toBe(await fingerprint(terms));
  });

  it("rejects a quote when the qualifying products change but the value does not", async () => {
    // An equal-value required/exempt swap keeps the deposit and the balance
    // identical, so only the qualifying product set tells the two apart.
    expect(await fingerprint({ ...terms, qualifyingProductIds: ["p_cup"] })).not.toBe(await fingerprint(terms));
  });

  it("ignores the order of the qualifying product ids", async () => {
    expect(await fingerprint({ ...terms, qualifyingProductIds: ["p_a", "p_mug"] }))
      .toBe(await fingerprint({ ...terms, qualifyingProductIds: ["p_mug", "p_a"] }));
  });

  it("rejects a quote when the configured amount changes but the capped deposit does not", async () => {
    // A configured 500 BDT deposit capped at 300 BDT of qualifying merchandise
    // and a configured 300 BDT deposit collect the same money, but they are
    // different merchant decisions.
    expect(await fingerprint({ ...terms, originalAmountMinor: 50000 })).not.toBe(await fingerprint(terms));
  });

  it("rejects a quote when the percentage deposit changes", async () => {
    expect(await fingerprint({ ...terms, percent: 25 })).not.toBe(await fingerprint(terms));
  });
});
