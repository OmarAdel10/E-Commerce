import { describe, expect, it } from "vitest";
import { resolveManualCodDeposit, resolveCodDepositQualifyingValue, resolveCodDepositQualifyingMerchandise, resolveCodDepositQualifyingMerchandiseMinor, resolveCodDepositQualifyingMerchandiseWhenApplicable, resolveProductDepositPolicy, manualCodDepositApplies } from "./manual-cod-deposit";
import type { CheckoutFlowSettings } from "../settings";
import type { PricingCurrency } from "@scalius/shared/currency-policy";
import { BUILT_IN_PAYMENT_PROVIDERS, CASH_ON_DELIVERY_AMOUNT_REASON, COD_PAYMENT_METHOD, type PaymentProviders } from "../payments";
import { ValidationError } from "../../errors";

function providers(amountIssue: string | null = null): PaymentProviders {
  return {
    amountIssue: (_method: string, _amountMinor: number, _currency: string) => amountIssue,
  } as unknown as PaymentProviders;
}

const shopCurrency: PricingCurrency = { code: "BDT", decimalPlaces: 2, priceIncrementMinor: 100 };

const baseSettings: Pick<CheckoutFlowSettings, "codDepositEnabled" | "codDepositMode" | "codDepositAmount" | "codDepositPercent" | "codDepositInstructions" | "codDepositDefaultProductPolicy"> = {
  codDepositEnabled: true,
  codDepositMode: "fixed",
  codDepositAmount: 200,
  codDepositPercent: 0,
  codDepositInstructions: "Pay on delivery",
  codDepositDefaultProductPolicy: "all",
};

const baseQuote = { totalMinor: 100000, currencyCode: "BDT" };

const baseCart = { allowsCashOnDelivery: true, giftCardsApplied: false };

function call(
    settings: typeof baseSettings | null = baseSettings,
    quote = baseQuote,
    currency = shopCurrency,
    cart = baseCart,
    providers_ = providers(),
    qualifyingMerchandiseMinor = 100000,
) {
  return resolveManualCodDeposit(settings, quote, currency, cart, providers_, {
    minor: qualifyingMerchandiseMinor,
    productIds: [],
  });
}

describe("resolveManualCodDeposit", () => {
  it("returns no terms when settings is null", () => {
    const { terms, error } = call(null, baseQuote, shopCurrency, baseCart, providers(), 100000);
    expect(terms).toBeNull();
    expect(error).toBeNull();
  });

  it("returns no terms when COD deposit is disabled", () => {
    const { terms, error } = call({ ...baseSettings, codDepositEnabled: false }, baseQuote, shopCurrency, baseCart, providers(), 100000);
    expect(terms).toBeNull();
    expect(error).toBeNull();
  });

  it("returns no terms when there is no qualifying merchandise", () => {
    const { terms, error } = call(baseSettings, baseQuote, shopCurrency, baseCart, providers(), 0);
    expect(terms).toBeNull();
    expect(error).toBeNull();
  });

  it("refuses when the cart does not allow COD", () => {
    const { terms, error } = call(baseSettings, baseQuote, shopCurrency, { ...baseCart, allowsCashOnDelivery: false }, providers(), 100000);
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("unavailable");
  });

  it("refuses when gift cards are applied", () => {
    const { terms, error } = call(baseSettings, baseQuote, shopCurrency, { ...baseCart, giftCardsApplied: true }, providers(), 100000);
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
  });

  it("refuses when the quote currency differs from the shop currency", () => {
    const { terms, error } = call(
      baseSettings,
      { ...baseQuote, currencyCode: "USD" },
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
  });

  it("keeps normal COD for an exempt cart priced in another market currency", () => {
    // Every product is exempt, so the cart carries no deposit: the deposit
    // currency rule must not take normal COD away from it.
    const { terms, error } = call(
      baseSettings,
      { ...baseQuote, currencyCode: "USD" },
      shopCurrency,
      baseCart,
      providers(),
      0,
    );
    expect(terms).toBeNull();
    expect(error).toBeNull();
  });

  it("refuses a fixed deposit of zero", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 0 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("greater than zero");
  });

  it("refuses a fixed deposit equal to the order total", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 1000 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("less than the order total");
  });

  it("accepts a valid fixed deposit", () => {
    const { terms, error } = call();
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 20000,
      balanceMinor: 80000,
      percent: null,
      instructions: "Pay on delivery",
    });
  });

  it("caps a fixed deposit at the qualifying merchandise value", () => {
    // Configured fixed 200.00 BDT (20000 minor) but only 100.00 BDT (10000 minor)
    // of qualifying merchandise: the deposit is capped at the qualifying value.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 200 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      10000,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 10000,
      balanceMinor: 90000,
      percent: null,
    });
  });

  it("keeps the deposit and the balance on the currency increment", () => {
    // A discounted basis breaks the increment: 99.50 BDT of qualifying
    // merchandise. The collected deposit stays on whole taka (99.00 BDT), so
    // the balance collected on delivery (6.00 BDT) is collectable too.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 200 },
      { totalMinor: 10500, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      9950,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 9900,
      balanceMinor: 600,
      originalAmountMinor: 20000,
    });
  });

  it("keeps a configured deposit that does not exceed the qualifying merchandise", () => {
    // Configured fixed 300.50 BDT (30050 minor) and 300.50 BDT (30050 minor) of
    // qualifying merchandise: the deposit stays exactly as configured, because
    // the configured amount is not worth more than the merchandise.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 300.5 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      30050,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 30050,
      balanceMinor: 69950,
      originalAmountMinor: 30050,
    });
  });

  it("refuses an exact deposit whose balance no courier can collect", () => {
    // The configured amount is kept exactly, so the balance falls below the
    // cash increment: the cash balance check refuses the order instead of the
    // deposit being quietly reduced.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 300.5 },
      { totalMinor: 30060, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers("Cash on delivery collects whole taka only."),
      30050,
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("whole taka");
  });

  it("accepts a valid percentage deposit on the qualifying value", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 20 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 20000,
      balanceMinor: 80000,
      percent: 20,
      instructions: "Pay on delivery",
    });
  });

  it("accepts the smallest percentage deposit on the qualifying value", () => {
    // One percent is the smallest deposit the settings allow: it must be
    // priced, not refused.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 1 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 1000,
      balanceMinor: 99000,
      percent: 1,
    });
  });

  it("refuses the order when the stored percentage cannot be a deposit", () => {
    // A percentage of zero or less is a corrupt setting, not a small deposit:
    // the order is refused instead of being placed without a deposit.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 0 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("the deposit must be greater than zero");
  });

  it("refuses the order when the stored percentage is negative", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: -10 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("the deposit must be greater than zero");
  });

  it("refuses the order when the stored percentage is above 99", () => {
    // A percentage above 99 is a corrupt setting: the order is refused
    // instead of taking a share the merchant never set.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 150 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("between 1 and 99");
  });

  it("refuses the order when the stored percentage is not a whole number", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 12.5 },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("between 1 and 99");
  });

  it("refuses the order when the stored deposit amount is not a usable amount", () => {
    // A stored amount above the money ceiling is a corrupt setting: the order
    // is refused instead of failing with a server error.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: Number.MAX_VALUE },
      baseQuote,
      shopCurrency,
      baseCart,
      providers(),
      100000,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("not a valid amount");
  });

  it("calculates a percentage deposit from qualifying merchandise only, not shipping", () => {
    // Order total 1000.00 BDT of which 600.00 BDT qualifies and 400.00 BDT is
    // exempt (or shipping is excluded). 20% of 600.00 = 120.00 BDT.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 20 },
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      60000,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 12000,
      balanceMinor: 88000,
      percent: 20,
    });
  });

  it("refuses the order when the percentage deposit cannot be represented at the currency increment", () => {
    // Qualifying merchandise is 1.00 BDT and the increment is 1.00 BDT, so 20%
    // would round up to the whole qualifying value. The order is refused: a
    // deposit the merchant configured must never turn into a plain COD order
    // without one.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 20 },
      { totalMinor: 10000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      100,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("cannot be represented at the currency increment");
  });

  it("refuses the order when the capped deposit cannot be represented at the currency increment", () => {
    // 0.50 BDT of qualifying merchandise cannot carry a 1.00 BDT cash deposit.
    // The order is refused instead of silently becoming a plain COD order
    // without the deposit the merchant configured.
    const { terms, error } = call(
      baseSettings,
      { totalMinor: 10000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      50,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("cannot be represented at the currency increment");
  });

  it("refuses the order when the stored percentage cannot be a deposit and the qualifying value is below one increment", () => {
    // A corrupt percentage is refused even when the qualifying value is too
    // small to carry a deposit: the order must not slip through as a normal
    // COD order with a broken deposit setting.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 0 },
      { totalMinor: 10000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      50,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("the deposit must be greater than zero");
  });

  it("refuses the order for a percentage deposit below one currency increment", () => {
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 20 },
      { totalMinor: 10000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      50,
    );
    expect(terms).toBeNull();
    expect(error?.message).toContain("cannot be represented at the currency increment");
  });

  it("rounds a percentage deposit up to the currency increment", () => {
    // 100.05 BDT qualifies, 15% is 15.0075 BDT, which rounds up to 16.00 BDT.
    const { terms, error } = call(
      { ...baseSettings, codDepositMode: "percentage", codDepositAmount: 0, codDepositPercent: 15 },
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      10005,
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({ depositMinor: 1600, balanceMinor: 98400, percent: 15 });
  });

  it("propagates provider amount issues with the COD reason", () => {
    const { terms, error } = call(baseSettings, baseQuote, shopCurrency, baseCart, providers("amount too low"), 100000);
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("amount too low");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((error as any).details.reason).toBe(CASH_ON_DELIVERY_AMOUNT_REASON);
  });
});

describe("resolveProductDepositPolicy", () => {
  it("required stays required", () => {
    expect(resolveProductDepositPolicy("required", "selected")).toBe("required");
    expect(resolveProductDepositPolicy("required", "all")).toBe("required");
  });
  it("exempt stays exempt", () => {
    expect(resolveProductDepositPolicy("exempt", "selected")).toBe("exempt");
    expect(resolveProductDepositPolicy("exempt", "all")).toBe("exempt");
  });
  it("inherit follows the global default", () => {
    expect(resolveProductDepositPolicy("inherit", "all")).toBe("required");
    expect(resolveProductDepositPolicy("inherit", "selected")).toBe("exempt");
    expect(resolveProductDepositPolicy(null, "all")).toBe("required");
    expect(resolveProductDepositPolicy(null, "selected")).toBe("exempt");
    expect(resolveProductDepositPolicy(undefined, "all")).toBe("required");
  });
  it("an unknown stored value fails closed with an error", () => {
    expect(() => resolveProductDepositPolicy("bogus", "all")).toThrow(ValidationError);
    expect(() => resolveProductDepositPolicy("bogus", "selected")).toThrow(ValidationError);
    expect(() => resolveProductDepositPolicy("INVALID", "all")).toThrow(ValidationError);
    expect(() => resolveProductDepositPolicy("", "all")).toThrow(ValidationError);
  });
  it("rejects unknown policy values with a descriptive message", () => {
    expect(() => resolveProductDepositPolicy("bogus", "all")).toThrow(
      "Invalid manual COD deposit policy: bogus. Expected inherit, required or exempt.",
    );
  });
});

describe("resolveCodDepositQualifyingValue", () => {
  const policies = new Map<string, string | null>([
    ["prod_required", "required"],
    ["prod_exempt", "exempt"],
    ["prod_inherit", "inherit"],
    ["prod_missing", null],
  ]);

  it("sums only required-products after their own discount, excluding gift cards", () => {
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 2, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 }, // 20000
        { productId: "prod_exempt", quantity: 10, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },  // 0 (exempt)
        { productId: "prod_inherit", quantity: 1, unitPriceMinor: 5000, isGiftCard: false, discountMinor: 0 },   // 0 (inherit + selected => exempt)
        { productId: "prod_giftcard", quantity: 1, unitPriceMinor: 50000, isGiftCard: true, discountMinor: 0 },   // 0 (gift card)
      ],
      policies,
      "selected",
    );
    expect(value).toBe(20000);
  });

  it("reduce qualifying value by order-level discount on qualifying line", () => {
    // 2 units @ 10000 = 20000 gross, 3000 order-level discount → 17000 qualifying
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 2, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 3000 },
      ],
      policies,
      "all",
    );
    expect(value).toBe(17000);
  });

  it("reduce qualifying value by applied discount on qualifying line (bundle saving already in quote discount)", () => {
    // 1 unit @ 10000 = 10000 gross, 2000 applied bundle discount in quote → 8000 qualifying
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 2000 },
      ],
      policies,
      "all",
    );
    expect(value).toBe(8000);
  });

  it("does not go negative when discounts exceed line value", () => {
    // 1 unit @ 10000 = 10000 gross, 15000 combined discounts → 0 qualifying (not negative)
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 15000 },
      ],
      policies,
      "all",
    );
    expect(value).toBe(0);
  });

  it("rejects a corrupt order-level discount instead of changing the basis", () => {
    expect(() =>
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: -1 },
        ],
        policies,
        "all",
      ),
    ).toThrow(/Invalid discount for a cart line/);
  });

  it("rejects a non-finite order-level discount instead of changing the basis", () => {
    expect(() =>
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: Number.NaN },
        ],
        policies,
        "all",
      ),
    ).toThrow(/Invalid discount for a cart line/);
  });

  it("keeps the internal product id out of the corrupt price error", () => {
    // The buyer reads this message: it must not carry an internal product id.
    expect(() =>
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_internal_42", quantity: 1, unitPriceMinor: Number.NaN, isGiftCard: false, discountMinor: 0 },
        ],
        new Map([["prod_internal_42", "required"]]),
        "all",
      ),
    ).toThrow(/Invalid unit price for a cart line/);
  });

  it("keeps the internal product id out of the missing policy error", () => {
    expect(() =>
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_internal_42", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
        ],
        new Map(),
        "all",
      ),
    ).toThrow(/Missing authoritative deposit policy for a cart line/);
  });

  it("inherit products require a deposit when the global default is all", () => {
    const value = resolveCodDepositQualifyingValue(
      [{ productId: "prod_inherit", quantity: 1, unitPriceMinor: 7000, isGiftCard: false, discountMinor: 0 }],
      policies,
      "all",
    );
    expect(value).toBe(7000);
  });

  it("inherit products do not require a deposit when the global default is selected", () => {
    const value = resolveCodDepositQualifyingValue(
      [{ productId: "prod_inherit", quantity: 1, unitPriceMinor: 7000, isGiftCard: false, discountMinor: 0 }],
      policies,
      "selected",
    );
    expect(value).toBe(0);
  });

  it("treats a product with no stored policy as inherit", () => {
    const value = resolveCodDepositQualifyingValue(
      [{ productId: "prod_missing", quantity: 3, unitPriceMinor: 4000, isGiftCard: false, discountMinor: 0 }],
      policies,
      "all",
    );
    expect(value).toBe(12000);
  });

  it("fails closed when a product carries a corrupt stored policy", () => {
    // A stored policy the store does not know must not silently exempt the
    // product: the order fails closed.
    expect(() =>
      resolveCodDepositQualifyingValue(
        [{ productId: "prod_corrupt", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 }],
        new Map([["prod_corrupt", "bogus"]]),
        "all",
      ),
    ).toThrow(/Invalid manual COD deposit policy: bogus/);
  });

  it("returns zero for an empty cart", () => {
    expect(resolveCodDepositQualifyingValue([], policies, "all")).toBe(0);
  });

  it("exempt products contribute zero even with discounts", () => {
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_exempt", quantity: 5, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 1000 },
      ],
      policies,
      "all",
    );
    expect(value).toBe(0);
  });

  it("EGP example: 30% deposit on qualifying merchandise after discounts", () => {
    // Required product: 500 EGP, exempt products: 400 EGP + 100 EGP.
    // No discounts, taxes or shipping.
    // Qualifying merchandise: 500 EGP. Deposit: 30% of 500 = 150 EGP.
    const egpPolicies = new Map<string, string | null>([
      ["prod_required_egp", "required"],
      ["prod_exempt_1", "exempt"],
      ["prod_exempt_2", "exempt"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required_egp", quantity: 1, unitPriceMinor: 50000, isGiftCard: false, discountMinor: 0 },
        { productId: "prod_exempt_1", quantity: 1, unitPriceMinor: 40000, isGiftCard: false, discountMinor: 0 },
        { productId: "prod_exempt_2", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(50000); // 500 EGP in minor units
  });

  it("order-level discount allocated proportionally to qualifying product", () => {
    // Required merchandise: 500 EGP, exempt merchandise: 500 EGP.
    // Order-wide discount: 20%, allocated proportionally.
    // Required product's share of discount: 20% of 500 = 100 EGP.
    // Qualifying merchandise after discount: 400 EGP.
    // Deposit percentage: 30% → 120 EGP deposit.
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
      ["prod_exempt", "exempt"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 50000, isGiftCard: false, discountMinor: 10000 },
        { productId: "prod_exempt", quantity: 1, unitPriceMinor: 50000, isGiftCard: false, discountMinor: 10000 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(40000); // 400 EGP qualifying after discount
  });

  it("order-level discount on exempt product does not reduce qualifying subtotal", () => {
    // Required product: 500 EGP (no discount).
    // Exempt product: 500 EGP with 20% discount (100 EGP off).
    // Qualifying merchandise: still 500 EGP (exempt product's discount doesn't count).
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
      ["prod_exempt", "exempt"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 50000, isGiftCard: false, discountMinor: 0 },
        { productId: "prod_exempt", quantity: 1, unitPriceMinor: 50000, isGiftCard: false, discountMinor: 10000 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(50000); // Only the required product counts
  });

  it("discounts on qualifying product are not double-counted", () => {
    // Required product: 1000 EGP gross.
    // Product-specific discount: 200 EGP.
    // Order-level discount allocated to same line: 100 EGP.
    // Combined discount on line: 300 EGP → qualifying: 700 EGP.
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 100000, isGiftCard: false, discountMinor: 30000 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(70000); // 100000 - 30000 = 70000
  });

  it("multiple quantities of same product with discount allocation", () => {
    // Required product: 3 units @ 200 EGP = 600 EGP gross.
    // Order-level discount: 120 EGP allocated to this line.
    // Qualifying: 480 EGP. Deposit 30% → 144 EGP.
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 3, unitPriceMinor: 20000, isGiftCard: false, discountMinor: 12000 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(48000); // 60000 - 12000 = 48000
  });

  it("zero-priced qualifying product contributes zero", () => {
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 5, unitPriceMinor: 0, isGiftCard: false, discountMinor: 0 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(0);
  });

  it("fully discounted qualifying product contributes zero", () => {
    const egpPolicies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    const value = resolveCodDepositQualifyingValue(
      [
        { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 10000 },
      ],
      egpPolicies,
      "all",
    );
    expect(value).toBe(0);
  });

  it("rejects negative unit price for a required product", () => {
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1, unitPriceMinor: -5000, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("rejects invalid quantity for a required product", () => {
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 0, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("rejects a fractional quantity for a required product", () => {
    // A cart line carries whole units: a fractional quantity is corrupt
    // authoritative data and fails closed.
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1.5, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("rejects a NaN quantity for a required product", () => {
    // A quantity that is not a number is corrupt authoritative data and
    // fails closed instead of pricing the line.
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: Number.NaN, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("rejects Infinity unit price for a required product", () => {
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1, unitPriceMinor: Infinity, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("rejects NaN qualifying merchandise value", () => {
    const { terms, error } = resolveManualCodDeposit(
      baseSettings,
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: NaN, productIds: [] },
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("invalid qualifying merchandise value");
  });

  it("rejects Infinity qualifying merchandise value", () => {
    const { terms, error } = resolveManualCodDeposit(
      baseSettings,
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: Infinity, productIds: [] },
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("invalid qualifying merchandise value");
  });

  it("rejects negative qualifying merchandise value", () => {
    const { terms, error } = resolveManualCodDeposit(
      baseSettings,
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: -5000, productIds: [] },
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("invalid qualifying merchandise value");
  });

  it("zero qualifying merchandise is legitimate (normal COD)", () => {
    const { terms, error } = resolveManualCodDeposit(
      baseSettings,
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: 0, productIds: [] },
    );
    expect(terms).toBeNull();
    expect(error).toBeNull();
  });

  it("preserves originalAmountMinor when fixed deposit is capped", () => {
    // Configured fixed: 200.00 BDT (20000 minor), qualifying: 100.00 BDT (10000 minor)
    // Deposit capped at 10000, but originalAmountMinor should be 20000
    const { terms, error } = resolveManualCodDeposit(
      { ...baseSettings, codDepositAmount: 200 },
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: 10000, productIds: [] },
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 10000,
      balanceMinor: 90000,
      originalAmountMinor: 20000,
    });
  });

  it("preserves originalAmountMinor when fixed deposit is not capped", () => {
    // Configured fixed: 200.00 BDT (20000 minor), qualifying: 500.00 BDT (50000 minor)
    // Deposit is 20000, originalAmountMinor should also be 20000
    const { terms, error } = resolveManualCodDeposit(
      { ...baseSettings, codDepositAmount: 200 },
      { totalMinor: 100000, currencyCode: "BDT" },
      shopCurrency,
      baseCart,
      providers(),
      { minor: 50000, productIds: [] },
    );
    expect(error).toBeNull();
    expect(terms).toMatchObject({
      depositMinor: 20000,
      balanceMinor: 80000,
      originalAmountMinor: 20000,
    });
  });

  it("missing product policy fails closed", () => {
    const policies = new Map<string, string | null>([
      ["prod_required", "required"],
    ]);
    // prod_unknown is in the cart but not in the policy map
    expect(() => {
      resolveCodDepositQualifyingValue(
        [
          { productId: "prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false, discountMinor: 0 },
          { productId: "prod_unknown", quantity: 1, unitPriceMinor: 5000, isGiftCard: false, discountMinor: 0 },
        ],
        policies,
        "all",
      );
    }).toThrow(ValidationError);
  });

  it("invalid global default product policy fails closed", () => {
    // "bogus" is not a valid global default product policy
    expect(() => {
      resolveProductDepositPolicy("inherit", "bogus" as "all" | "selected");
    }).toThrow(ValidationError);
  });
});

describe("resolveCodDepositQualifyingMerchandiseMinor", () => {
  const quoteLines = [
    { lineId: "cart:0:var_default_prod_required", discountMinor: 0 },
    { lineId: "cart:1:var_default_prod_exempt", discountMinor: 0 },
    { lineId: "cart:2:var_default_prod_required", discountMinor: 3000 },
  ];
  const policies = new Map<string, string | null>([
    ["prod_required", "required"],
    ["prod_exempt", "exempt"],
  ]);
  const cartItems = [
    { index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 2, unitPriceMinor: 10000, isGiftCard: false },
    { index: 1, productId: "prod_exempt", variantId: "var_default_prod_exempt", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
    { index: 2, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
  ];

  it("sums qualifying merchandise after per-line quote discounts only (bundle saving already in quote)", () => {
    // line 0: 2 x 10000 = 20000 (required); line 1 exempt -> 0;
    // line 2: 1 x 10000 - 3000 quote discount = 7000 (required); bundle saving already in quote discount
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines, cartItems, productPolicyById: policies, globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(27000);
  });

  it("excludes gift card lines from the qualifying basis", () => {
    const items = [...cartItems, { index: 3, productId: "prod_gc", variantId: "var_default_prod_gc", quantity: 1, unitPriceMinor: 50000, isGiftCard: true }];
    const lines = [...quoteLines, { lineId: "cart:3:var_default_prod_gc", discountMinor: 0 }];
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: lines, cartItems: items, productPolicyById: policies, globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(27000);
  });

  it("treats a line with no discount as a legitimate zero discount", () => {
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [{ lineId: "cart:0:var_default_prod_required", discountMinor: 0 }],
      cartItems: [{ index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false }],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(10000);
  });

  it("uses the cart line price with the quote discount as the basis", () => {
    // The quote prices the line at 11000 with the 1000 tax already inside it:
    // the deposit basis is that price, never the price plus its tax again.
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [{ lineId: "cart:0:var_default_prod_required", discountMinor: 0 }],
      cartItems: [{ index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 11000, isGiftCard: false }],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(11000);
  });

  it("keeps the tax-exclusive cart line price as the basis", () => {
    // The quote prices the line at 10000 without tax: the deposit basis is
    // that price, never the price plus a tax the quote did not apply.
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [{ lineId: "cart:0:var_default_prod_required", discountMinor: 0 }],
      cartItems: [{ index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false }],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(10000);
  });

  it("never counts shipping or its tax as qualifying merchandise", () => {
    // The quote also carries the shipping line and the tax on it. Shipping is
    // not a cart line, so neither it nor its tax enters the basis.
    const value = resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [
        { lineId: "cart:0:var_default_prod_required", discountMinor: 0 },
        { lineId: "shipping:standard", discountMinor: 0 },
      ],
      cartItems: [{ index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false }],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(value).toBe(10000);
  });

  it("fails closed when a cart line has no authoritative quote allocation", () => {
    // The cart has a line the quote does not cover: inconsistent pricing data.
    expect(() => resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [{ lineId: "cart:0:var_default_prod_required", discountMinor: 0 }],
      cartItems: [{ index: 5, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false }],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    })).toThrow(ValidationError);
  });

  it("fails closed when a cart line's product has no authoritative policy", () => {
    expect(() => resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [{ lineId: "cart:0:var_default_prod_unknown", discountMinor: 0 }],
      cartItems: [{ index: 0, productId: "prod_unknown", variantId: "var_default_prod_unknown", quantity: 1, unitPriceMinor: 10000, isGiftCard: false }],
      productPolicyById: new Map([["prod_required", "required"]]),
      globalDefaultProductPolicy: "all",
    })).toThrow(ValidationError);
  });

  it("returns zero for an empty cart", () => {
    expect(resolveCodDepositQualifyingMerchandiseMinor({
      quoteLines: [], cartItems: [], productPolicyById: policies, globalDefaultProductPolicy: "all",
    })).toBe(0);
  });
});

describe("resolveCodDepositQualifyingMerchandise", () => {
  const policies = new Map<string, string | null>([
    ["prod_required", "required"],
    ["prod_other", "required"],
    ["prod_exempt", "exempt"],
    ["prod_gc", "required"],
  ]);

  it("names each qualifying product once, in cart order", () => {
    const result = resolveCodDepositQualifyingMerchandise({
      quoteLines: [
        { lineId: "cart:0:var_default_prod_required", discountMinor: 0 },
        { lineId: "cart:1:var_default_prod_other", discountMinor: 0 },
        { lineId: "cart:2:var_default_prod_required", discountMinor: 0 },
      ],
      cartItems: [
        { index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
        { index: 1, productId: "prod_other", variantId: "var_default_prod_other", quantity: 1, unitPriceMinor: 5000, isGiftCard: false },
        { index: 2, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
      ],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(result.productIds).toEqual(["prod_required", "prod_other"]);
    expect(result.minor).toBe(25000);
  });

  it("omits a product whose only line contributes nothing after discounts", () => {
    const result = resolveCodDepositQualifyingMerchandise({
      quoteLines: [
        { lineId: "cart:0:var_default_prod_required", discountMinor: 0 },
        { lineId: "cart:1:var_default_prod_other", discountMinor: 10000 },
      ],
      cartItems: [
        { index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
        { index: 1, productId: "prod_other", variantId: "var_default_prod_other", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
      ],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(result.productIds).toEqual(["prod_required"]);
    expect(result.minor).toBe(10000);
  });

  it("omits gift card products even when their policy requires a deposit", () => {
    const result = resolveCodDepositQualifyingMerchandise({
      quoteLines: [{ lineId: "cart:0:var_default_prod_gc", discountMinor: 0 }],
      cartItems: [
        { index: 0, productId: "prod_gc", variantId: "var_default_prod_gc", quantity: 1, unitPriceMinor: 50000, isGiftCard: true },
      ],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(result.productIds).toEqual([]);
    expect(result.minor).toBe(0);
  });

  it("omits exempt products from the qualifying set", () => {
    const result = resolveCodDepositQualifyingMerchandise({
      quoteLines: [{ lineId: "cart:0:var_default_prod_exempt", discountMinor: 0 }],
      cartItems: [
        { index: 0, productId: "prod_exempt", variantId: "var_default_prod_exempt", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
      ],
      productPolicyById: policies,
      globalDefaultProductPolicy: "all",
    });
    expect(result.productIds).toEqual([]);
    expect(result.minor).toBe(0);
  });
});

describe("resolveCodDepositQualifyingMerchandiseWhenApplicable", () => {
  const cartItems = [
    { index: 0, productId: "prod_required", variantId: "var_default_prod_required", quantity: 1, unitPriceMinor: 10000, isGiftCard: false },
  ];
  const productPolicyById = new Map<string, string | null>([["prod_required", "required"]]);

  it("reads no deposit basis when no deposit can apply", () => {
    // The quote does not cover the cart line: with no deposit in play the
    // checkout must not read the deposit basis at all, so the inconsistency
    // cannot fail a checkout that carries no deposit.
    const result = resolveCodDepositQualifyingMerchandiseWhenApplicable(false, {
      quoteLines: [],
      cartItems,
      productPolicyById,
      globalDefaultProductPolicy: "all",
    });
    expect(result).toEqual({ minor: 0, productIds: [] });
  });

  it("reads the deposit basis when a deposit can apply", () => {
    const result = resolveCodDepositQualifyingMerchandiseWhenApplicable(true, {
      quoteLines: [{ lineId: "cart:0:var_default_prod_required", discountMinor: 0 }],
      cartItems,
      productPolicyById,
      globalDefaultProductPolicy: "all",
    });
    expect(result).toEqual({ minor: 10000, productIds: ["prod_required"] });
  });
});

describe("manualCodDepositApplies", () => {
  // An order that can pay cash on delivery in a country cash on delivery
  // serves: the quote carries deposit terms and reads the deposit basis.
  const applies = {
    codDepositEnabled: true,
    allowsCashOnDelivery: true,
    giftCardsApplied: false,
    codEnabled: true,
    codCountryIssue: null,
  };

  it("carries deposit terms for an order that can pay cash on delivery", () => {
    expect(manualCodDepositApplies(applies)).toBe(true);
  });

  it("carries no deposit terms when the store switched the deposit off", () => {
    expect(manualCodDepositApplies({ ...applies, codDepositEnabled: false })).toBe(false);
  });

  it("carries no deposit terms when the fulfilment takes no cash", () => {
    expect(manualCodDepositApplies({ ...applies, allowsCashOnDelivery: false })).toBe(false);
  });

  it("carries no deposit terms when gift cards pay the order", () => {
    expect(manualCodDepositApplies({ ...applies, giftCardsApplied: true })).toBe(false);
  });

  it("carries no deposit terms when cash on delivery is not on offer", () => {
    // The buyer cannot pay by cash on delivery, so the quote reads no deposit
    // basis: a pricing inconsistency in the deposit policy cannot fail a quote
    // that never pays by cash.
    expect(manualCodDepositApplies({ ...applies, codEnabled: false })).toBe(false);
  });

  it("carries no deposit terms in a country cash on delivery does not serve", () => {
    // The order cannot pay cash on delivery at all, so the quote reads no
    // deposit basis: a pricing inconsistency in the deposit policy cannot
    // fail a quote that never pays by cash.
    expect(manualCodDepositApplies({
      ...applies,
      codCountryIssue: "Cash on delivery isn't available for this delivery country. Choose an online payment method.",
    })).toBe(false);
  });
});

describe("resolveManualCodDeposit — a market priced below the cash increment", () => {
  // A BDT market may price in paisa (its price increment may be 1), while
  // cash on delivery collects whole taka.
  const paisaMarket: PricingCurrency = { code: "BDT", decimalPlaces: 2, priceIncrementMinor: 1 };
  const paisaQuote = { totalMinor: 10500, currencyCode: "BDT" };
  const percentageSettings = {
    ...baseSettings,
    codDepositMode: "percentage" as const,
    codDepositPercent: 50,
  };

  it("rounds the percentage deposit so the balance is collectable", () => {
    // Half of 105.00 BDT is 52.50 BDT, which no courier can collect. The
    // deposit is rounded up to the whole taka, so the balance left for
    // collection is a collectable amount.
    const { terms, error } = call(
      percentageSettings,
      paisaQuote,
      paisaMarket,
      baseCart,
      BUILT_IN_PAYMENT_PROVIDERS,
      10500,
    );
    expect(error).toBeNull();
    expect(terms?.depositMinor).toBe(5300);
    expect(terms?.balanceMinor).toBe(5200);
  });

  it("keeps a configured amount exact and refuses the order when the balance is not collectable", () => {
    // The merchant configured 52.50 BDT. A configured amount is never rounded
    // to another amount, so the balance cannot be collected in whole taka and
    // cash on delivery is refused for that order.
    const { terms, error } = call(
      { ...baseSettings, codDepositAmount: 52.5 },
      paisaQuote,
      paisaMarket,
      baseCart,
      BUILT_IN_PAYMENT_PROVIDERS,
      10500,
    );
    expect(terms).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("can't be paid on delivery");
  });
});
