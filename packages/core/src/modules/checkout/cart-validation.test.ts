// packages/core/src/modules/checkout/cart-validation.test.ts
// Coverage tests for cart-validation.ts codDepositPolicy on product rows
// (addresses coverage reviewer finding: cart-validation.ts codDepositPolicy untested)
// The cart query is checked against a real migrated store: a cart with no
// products reads no rows, and the deposit policy a product carries comes
// back with it.

import { describe, expect, it } from "vitest";
import { createSqliteD1Database } from "@scalius/database/testing/sqlite-d1";
import { selectStorefrontCartProductRows, resolveStorefrontCartValidationFromRows, presentStorefrontCartValidation, resolveCartPaymentMethods } from "./cart-validation";
import { BUILT_IN_PAYMENT_PROVIDERS } from "../payments";
import type { StorefrontCartProductRow } from "./cart-validation";

describe("cart-validation.ts — codDepositPolicy pass-through", () => {
    it("resolveStorefrontCartValidationFromRows preserves codDepositPolicy from product rows", () => {
        const productRows: StorefrontCartProductRow[] = [
            {
                id: "prod_required",
                name: "Required Deposit Product",
                isActive: true,
                priceMinor: 10000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "required",
            },
            {
                id: "prod_exempt",
                name: "Exempt Deposit Product",
                isActive: true,
                priceMinor: 5000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "exempt",
            },
            {
                id: "prod_inherit",
                name: "Inherit Deposit Product",
                isActive: true,
                priceMinor: 8000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "inherit",
            },
        ];

        const result = resolveStorefrontCartValidationFromRows(
            [],
            {
                currencyCode: "EGP",
                priceIncrementMinor: 1,
            },
            productRows,
            [],
            new Map(),
        );

        // Verify codDepositPolicy is preserved in productRows output
        expect(result.productRows).toHaveLength(3);
        const byId = new Map(result.productRows.map((r) => [r.id, r.codDepositPolicy]));
        expect(byId.get("prod_required")).toBe("required");
        expect(byId.get("prod_exempt")).toBe("exempt");
        expect(byId.get("prod_inherit")).toBe("inherit");
    });

    it("resolveStorefrontCartValidationFromRows keeps every product row", () => {
        const productRows: StorefrontCartProductRow[] = [
            {
                id: "prod_active",
                name: "Active Product",
                isActive: true,
                priceMinor: 10000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "required",
            },
            {
                id: "prod_inactive",
                name: "Inactive Product",
                isActive: false,
                priceMinor: 5000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "exempt",
            },
        ];

        const result = resolveStorefrontCartValidationFromRows(
            [],
            {
                currencyCode: "EGP",
                priceIncrementMinor: 1,
            },
            productRows,
            [],
            new Map(),
        );

        // Both product rows are in productRows output (filtering happens at DB level)
        expect(result.productRows).toHaveLength(2);
        // The row keeps the deposit policy it carries, inactive or not.
        expect(result.productRows.map((row) => row.codDepositPolicy)).toEqual(["required", "exempt"]);
    });
});

describe("cart-validation.ts — the cart query reads the deposit policy", () => {
    it("returns the deposit policy each product row carries", async () => {
        const testDb = createSqliteD1Database();
        try {
            // The migration publishes a new product to every channel, so the
            // cart query finds these rows without a publication of its own.
            testDb.sqlite.exec(`
                INSERT INTO products (id, name, slug, cod_deposit_policy, is_active, price_minor, aggregate_revision)
                VALUES ('cart_required', 'Required Cart Product', 'cart-required', 'required', 1, 10000, 1),
                       ('cart_exempt', 'Exempt Cart Product', 'cart-exempt', 'exempt', 1, 5000, 1),
                       ('cart_inherit', 'Inherit Cart Product', 'cart-inherit', 'inherit', 1, 8000, 1);
            `);

            const rows = await selectStorefrontCartProductRows(
                testDb.db,
                ["cart_required", "cart_exempt", "cart_inherit"],
            );

            const byId = new Map(rows.map((row) => [row.id, row.codDepositPolicy]));
            expect(byId.get("cart_required")).toBe("required");
            expect(byId.get("cart_exempt")).toBe("exempt");
            expect(byId.get("cart_inherit")).toBe("inherit");
        } finally {
            testDb.sqlite.close();
        }
    });

    it("reads no rows for a cart with no products", async () => {
        const testDb = createSqliteD1Database();
        try {
            expect(await selectStorefrontCartProductRows(testDb.db, [])).toEqual([]);
        } finally {
            testDb.sqlite.close();
        }
    });
});

describe("cart-validation.ts — presented cart never leaks product rows", () => {
    it("presentStorefrontCartValidation omits the internal productRows", () => {
        const productRows: StorefrontCartProductRow[] = [
            {
                id: "prod_required",
                name: "Required Deposit Product",
                isActive: true,
                priceMinor: 10000,
                discountBps: 0,
                discountType: "percentage",
                discountAmountMinor: 0,
                freeDelivery: false,
                shippingProfileId: null,
                defaultWeightGrams: null,
                taxClassId: null,
                isGiftCard: false,
                customizationSchema: null,
                codDepositPolicy: "required",
            },
        ];

        const result = resolveStorefrontCartValidationFromRows(
            [],
            {
                currencyCode: "EGP",
                priceIncrementMinor: 1,
            },
            productRows,
            [],
            new Map(),
        );

        const presented = presentStorefrontCartValidation(result, 2) as Record<string, unknown>;
        expect(presented.productRows).toBeUndefined();
        expect("productRows" in presented).toBe(false);
    });
});

describe("cart-validation.ts — cash on delivery settles in the market currency", () => {
    const allowsCashOnDelivery = { allowsCashOnDelivery: true };

    it("offers cash on delivery for a Bangladeshi delivery priced in BDT", () => {
        expect(resolveCartPaymentMethods(["cod"], allowsCashOnDelivery, "BD", BUILT_IN_PAYMENT_PROVIDERS, "BDT")).toEqual(["cod"]);
    });

    it("offers cash on delivery for an Egyptian delivery priced in EGP", () => {
        expect(resolveCartPaymentMethods(["cod"], allowsCashOnDelivery, "EG", BUILT_IN_PAYMENT_PROVIDERS, "EGP")).toEqual(["cod"]);
    });

    it("withholds cash on delivery from an Egyptian delivery priced in BDT", () => {
        expect(resolveCartPaymentMethods(["cod"], allowsCashOnDelivery, "EG", BUILT_IN_PAYMENT_PROVIDERS, "BDT")).toEqual([]);
    });

    it("withholds cash on delivery from a Bangladeshi delivery priced in EGP", () => {
        expect(resolveCartPaymentMethods(["cod"], allowsCashOnDelivery, "BD", BUILT_IN_PAYMENT_PROVIDERS, "EGP")).toEqual([]);
    });

    it("keeps online payment methods for a delivery priced in another currency", () => {
        expect(resolveCartPaymentMethods(["stripe"], allowsCashOnDelivery, "EG", BUILT_IN_PAYMENT_PROVIDERS, "BDT")).toEqual(["stripe"]);
    });
});
