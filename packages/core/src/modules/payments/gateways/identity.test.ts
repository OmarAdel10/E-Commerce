// packages/core/src/modules/payments/gateways/identity.test.ts
// Tests for COD country policy: cash on delivery serves Bangladesh and, where
// a merchant configures an eligible Egyptian market, currency, delivery method
// and the COD payment method, Egypt.
import { describe, expect, it } from "vitest";
import { COD_COUNTRIES, codSettlementCurrency, codSettlementCurrencyIssue } from "./identity";
import { BUILT_IN_PAYMENT_PROVIDERS } from "./registry";

describe("COD_COUNTRIES — country policy", () => {
    it("COD_COUNTRIES includes Bangladesh and Egypt", () => {
        expect(COD_COUNTRIES).toEqual(["BD", "EG"]);
    });

    it("COD_COUNTRIES contains Bangladesh", () => {
        expect(COD_COUNTRIES).toContain("BD");
    });

    it("COD_COUNTRIES contains Egypt", () => {
        expect(COD_COUNTRIES).toContain("EG");
    });

    it("COD_COUNTRIES contains exactly two countries", () => {
        expect(COD_COUNTRIES).toHaveLength(2);
    });
});

describe("cash on delivery country gate", () => {
    it("serves an Egyptian delivery", () => {
        // The gate reads the same country list the policy states: Egypt is
        // served, so the checkout offers cash on delivery there.
        expect(BUILT_IN_PAYMENT_PROVIDERS.countryIssue("cod", "EG")).toBeNull();
    });

    it("refuses a country cash on delivery does not serve", () => {
        expect(BUILT_IN_PAYMENT_PROVIDERS.countryIssue("cod", "US")).not.toBeNull();
    });

    it("refuses a foreign store country too", () => {
        expect(BUILT_IN_PAYMENT_PROVIDERS.countryIssue("cod", "US", "store")).not.toBeNull();
    });
});

describe("cash on delivery settlement currency", () => {
    it("collects BDT in Bangladesh and EGP in Egypt", () => {
        expect(codSettlementCurrency("BD")).toBe("BDT");
        expect(codSettlementCurrency("EG")).toBe("EGP");
    });

    it("has no settlement currency for a country cash on delivery does not serve", () => {
        expect(codSettlementCurrency("US")).toBeNull();
        expect(codSettlementCurrency(null)).toBeNull();
        expect(codSettlementCurrency("")).toBeNull();
    });

    it("allows the settlement currency of the country", () => {
        expect(codSettlementCurrencyIssue("BD", "BDT")).toBeNull();
        expect(codSettlementCurrencyIssue("EG", "EGP")).toBeNull();
    });

    it("refuses an order priced in another currency", () => {
        expect(codSettlementCurrencyIssue("EG", "BDT")).toContain("EGP");
        expect(codSettlementCurrencyIssue("BD", "EGP")).toContain("BDT");
    });

    it("says nothing when the country or the currency is unknown", () => {
        expect(codSettlementCurrencyIssue(null, "BDT")).toBeNull();
        expect(codSettlementCurrencyIssue("EG", null)).toBeNull();
    });
});
