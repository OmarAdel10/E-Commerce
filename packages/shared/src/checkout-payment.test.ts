import { describe, expect, it } from "vitest";
import { manualCodPercentageDepositMinor, manualCodDepositFingerprintIdentity, isDepositPaymentRequired } from "./checkout-payment";
import type { FulfillmentType } from "./fulfilment";

describe("manualCodPercentageDepositMinor", () => {
  const incrementMinor = 100;

  it("rounds the qualifying share up to the pricing increment", () => {
    // 20% of 10000 = 2000, already on increment
    expect(manualCodPercentageDepositMinor(10000, 20, incrementMinor)).toBe(2000);
  });

  it("rounds the qualifying share up when it is not on the increment", () => {
    // 10005 * 15% = 1500.75, /100 = 15.0075, ceil = 16, *100 = 1600
    expect(manualCodPercentageDepositMinor(10005, 15, incrementMinor)).toBe(1600);
  });

  it("returns 0 for 0 percent of the qualifying value", () => {
    expect(manualCodPercentageDepositMinor(10000, 0, incrementMinor)).toBe(0);
  });

  it("returns the qualifying value minus one increment for 99 percent", () => {
    // 99% of 10000 = 9900, rounded up to 9900 (on increment), but 9900 < 10000 so no adjustment
    expect(manualCodPercentageDepositMinor(10000, 99, incrementMinor)).toBe(9900);
  });

  it("subtracts one increment when the rounded deposit would reach the qualifying value", () => {
    // 100% of 10000 = 10000, but the deposit must stay below the qualifying
    // value so the courier still collects a balance → 9900
    expect(manualCodPercentageDepositMinor(10000, 100, incrementMinor)).toBe(9900);
  });

  it("rounds a small qualifying value up", () => {
    // 50% of 150 = 75, rounded up to 100 (increment of 100), but 100 < 150
    expect(manualCodPercentageDepositMinor(150, 50, incrementMinor)).toBe(100);
  });

  it("uses minimum step of 1 when incrementMinor is 0", () => {
    // incrementMinor = 0 → step = 1, so no rounding beyond integer
    expect(manualCodPercentageDepositMinor(10000, 25, 0)).toBe(2500);
  });

  it("returns 0 when there is no qualifying merchandise", () => {
    // No qualifying merchandise means ordinary COD, never a negative deposit.
    expect(manualCodPercentageDepositMinor(0, 50, incrementMinor)).toBe(0);
    expect(manualCodPercentageDepositMinor(0, 0, incrementMinor)).toBe(0);
    expect(manualCodPercentageDepositMinor(0, 50, 1)).toBe(0);
  });

  it("refuses an invalid qualifying value", () => {
    // Invalid financial input fails closed instead of pricing a bogus deposit.
    expect(() => manualCodPercentageDepositMinor(-1, 50, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(Number.NaN, 50, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(Number.POSITIVE_INFINITY, 50, incrementMinor)).toThrow(RangeError);
  });

  it("refuses an invalid percentage", () => {
    expect(() => manualCodPercentageDepositMinor(10000, Number.NaN, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(10000, -1, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(10000, 101, incrementMinor)).toThrow(RangeError);
  });

  it("refuses an invalid increment", () => {
    expect(() => manualCodPercentageDepositMinor(10000, 20, Number.NaN)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(10000, 20, -1)).toThrow(RangeError);
  });

  it("refuses a fractional qualifying value", () => {
    // Minor units are whole currency units: a fraction cannot be collected.
    expect(() => manualCodPercentageDepositMinor(10000.5, 20, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(0.5, 20, incrementMinor)).toThrow(RangeError);
  });

  it("refuses a fractional currency increment", () => {
    // The pricing increment is whole minor units too.
    expect(() => manualCodPercentageDepositMinor(10000, 20, 100.5)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(10000, 20, 0.5)).toThrow(RangeError);
  });

  it("refuses an unsafe integer qualifying value", () => {
    // Beyond MAX_SAFE_INTEGER the arithmetic loses minor units.
    expect(() => manualCodPercentageDepositMinor(Number.MAX_SAFE_INTEGER + 1, 20, incrementMinor)).toThrow(RangeError);
  });

  it("refuses an unsafe integer currency increment", () => {
    expect(() => manualCodPercentageDepositMinor(10000, 20, Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });

  it("refuses a deposit that overflows the safe integer range", () => {
    // A qualifying value at the safe limit rounded up to a coarser increment
    // leaves the safe range: the deposit is refused instead of wrapped.
    expect(() => manualCodPercentageDepositMinor(Number.MAX_SAFE_INTEGER, 100, incrementMinor)).toThrow(RangeError);
    expect(() => manualCodPercentageDepositMinor(Number.MAX_SAFE_INTEGER, 100, 2)).toThrow(RangeError);
  });
});

describe("manualCodDepositFingerprintIdentity", () => {
  const terms = {
    depositMinor: 5000,
    balanceMinor: 25000,
    percent: null,
    instructions: "Pay the agent",
    originalAmountMinor: 50000,
    qualifyingMerchandiseMinor: 30000,
    qualifyingProductIds: ["p_b", "p_a"],
  };

  it("names the deposit split, the configured amount and the qualifying basis", () => {
    // The identity is what a quote fingerprint hashes: the money the buyer
    // pays, the money the courier collects, the configured amount before the
    // cap, the qualifying value and the products that qualified.
    expect(manualCodDepositFingerprintIdentity(terms)).toEqual([
      5000, 25000, null, "Pay the agent", 50000, 30000, ["p_a", "p_b"],
    ]);
  });

  it("orders the qualifying product ids deterministically", () => {
    // The cart order of the qualifying products is not a buyer-visible fact:
    // the identity sorts them so the same basis always hashes the same way.
    expect(manualCodDepositFingerprintIdentity({ ...terms, qualifyingProductIds: ["p_c", "p_a", "p_b"] })[6])
      .toEqual(["p_a", "p_b", "p_c"]);
  });
});

describe("isDepositPaymentRequired", () => {
  const codLines: (FulfillmentType | null)[] = ["ship"];

  it("returns false when partial payment disabled", () => {
    expect(isDepositPaymentRequired({ partialPaymentEnabled: false, partialPaymentAmount: 5000 }, 10000, codLines)).toBe(false);
  });

  it("returns false when deposit amount is zero", () => {
    expect(isDepositPaymentRequired({ partialPaymentEnabled: true, partialPaymentAmount: 0 }, 10000, codLines)).toBe(false);
  });

  it("returns false when deposit equals or exceeds total", () => {
    expect(isDepositPaymentRequired({ partialPaymentEnabled: true, partialPaymentAmount: 10000 }, 10000, codLines)).toBe(false);
    expect(isDepositPaymentRequired({ partialPaymentEnabled: true, partialPaymentAmount: 15000 }, 10000, codLines)).toBe(false);
  });

  it("returns true when partial payment enabled with valid deposit and COD lines", () => {
    expect(isDepositPaymentRequired({ partialPaymentEnabled: true, partialPaymentAmount: 3000 }, 10000, codLines)).toBe(true);
  });

  it("returns false when COD not allowed (digital lines)", () => {
    expect(isDepositPaymentRequired({ partialPaymentEnabled: true, partialPaymentAmount: 3000 }, 10000, ["digital"])).toBe(false);
  });
});
