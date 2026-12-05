// packages/core/src/modules/checkout/combined-discount-deposit.integration.test.ts
// A platform promotion and an app discount on the same cart, priced by the
// real pipeline (pricing.ts: the platform's discount, then the app's, then
// tax), with the deposit basis, the COD balance and the persisted order and
// payment plan verified with exact amounts.
//
// The app is the checkout app contract (CheckoutAppFunctions) the API builds
// from the store's plugin registrations: a fake app answers one point, the
// pipeline prices it exactly as it prices a real plugin answer.
import { describe, expect, it } from "vitest";
import { createGiftCardCheckoutFixture, DELIVERY, line } from "../../testing/gift-card-checkout";
import { activatePromotion, createPromotionDraft } from "../promotions";
import type { CheckoutAppFunctions } from "./app-functions";
import type { PluginFunctionOutput, PluginRunPoint } from "@scalius/shared/plugins";

// 2 x p_mug @ 30000 = 60000 merchandise, delivery 6000, no tax.
const MERCHANDISE_MINOR = 60000;
const SHIPPING_MINOR = 6000;
// The platform takes 20% of the merchandise: 12000.
const PLATFORM_DISCOUNT_MINOR = 12000;
// The app takes 10% of what the platform left (48000): 4800.
const APP_DISCOUNT_MINOR = 4800;
const TOTAL_DISCOUNT_MINOR = PLATFORM_DISCOUNT_MINOR + APP_DISCOUNT_MINOR;
const TOTAL_MINOR = MERCHANDISE_MINOR - TOTAL_DISCOUNT_MINOR + SHIPPING_MINOR;
// The deposit basis is the net merchandise of the required products: shipping
// is not merchandise.
const QUALIFYING_MINOR = MERCHANDISE_MINOR - TOTAL_DISCOUNT_MINOR;
// 25% of the qualifying merchandise.
const DEPOSIT_MINOR = 10800;
const BALANCE_MINOR = TOTAL_MINOR - DEPOSIT_MINOR;

/** The store's automatic 20% off promotion. */
async function createPlatformPromotion(db: Parameters<typeof createPromotionDraft>[0], name: string) {
    const { id } = await createPromotionDraft(db, {
        name,
        method: "automatic",
        priority: 100,
        combinesWith: { product: false, order: false, shipping: false },
        startsAt: null,
        endsAt: null,
        timezone: "Asia/Dhaka",
        codes: [],
        conditions: [],
        effects: [{
            target: "order",
            allocation: "once",
            kind: "percentage_off",
            config: { basisPoints: 2000 },
        }],
        customerSegmentIds: [],
    });
    await activatePromotion(db, id, 1);
}

/** One app answering `checkout.discounts` with a percentage off the order. */
function appFunctions(percent: number): CheckoutAppFunctions {
    const output: PluginFunctionOutput<"checkout.discounts"> = {
        discounts: [{
            title: "App 10% order discount",
            target: { kind: "order" },
            value: { type: "percentage", percent },
        }],
    };
    return {
        points: new Set<PluginRunPoint>(["checkout.discounts"]),
        run: (async () => [{
            pluginId: "app_discount",
            appName: "App Discount",
            priority: 0,
            output,
        }]) as CheckoutAppFunctions["run"],
        report: () => undefined,
    };
}

describe("combined platform and app discount through the COD deposit pipeline", () => {
    it("prices both discounts, then persists the deposit and the balance", async () => {
        const fixture = createGiftCardCheckoutFixture();
        try {
            await createPlatformPromotion(fixture.db, "20% off order");

            const result = await fixture.checkout({
                ...DELIVERY,
                shippingCountryCode: "BD",
                items: [line("p_mug", "v_mug", 2, 300)],
            }, {
                apps: appFunctions(10),
                codDeposit: { percent: 25, instructions: "Pay on delivery" },
            });

            // The quote the buyer reviewed: both discounts, one total.
            expect(result.commitPayload.taxQuote.discountMinor).toBe(TOTAL_DISCOUNT_MINOR);
            expect(result.commitPayload.taxQuote.subtotalMinor).toBe(MERCHANDISE_MINOR);
            expect(result.commitPayload.taxQuote.shippingMinor).toBe(SHIPPING_MINOR);
            expect(result.commitPayload.taxQuote.totalMinor).toBe(TOTAL_MINOR);
            // The line carries both discounts: the platform's 12000 and the app's 4800.
            expect(result.commitPayload.taxQuote.lines[0]?.discountMinor).toBe(TOTAL_DISCOUNT_MINOR);
            // The app's own discount is applied and carried by the commit.
            expect(result.commitPayload.appDiscounts).toEqual([{
                pluginId: "app_discount",
                appName: "App Discount",
                title: "App 10% order discount",
                code: null,
                target: "order",
                amountMinor: APP_DISCOUNT_MINOR,
                shippingAmountMinor: 0,
                lines: [{ lineId: result.commitPayload.taxQuote.lines[0]?.lineId, amountMinor: APP_DISCOUNT_MINOR }],
            }]);

            // The persisted order.
            const order = fixture.one<{
                subtotal_amount_minor: number;
                discount_amount_minor: number;
                total_amount_minor: number;
                currency_code: string;
            }>("SELECT subtotal_amount_minor, discount_amount_minor, total_amount_minor, currency_code FROM orders WHERE id = ?", result.orderId);
            expect(order.subtotal_amount_minor).toBe(MERCHANDISE_MINOR);
            expect(order.discount_amount_minor).toBe(TOTAL_DISCOUNT_MINOR);
            expect(order.total_amount_minor).toBe(TOTAL_MINOR);
            expect(order.currency_code).toBe("BDT");

            // The persisted payment plan: the deposit basis is the net
            // merchandise, the balance is what cash collects on delivery.
            const plan = fixture.one<{
                total_amount_minor: number;
                deposit_amount_minor: number;
                balance_due_minor: number;
                qualifying_merchandise_minor: number;
                qualifying_product_ids: string | null;
                cod_deposit_amount: number;
                percent: number | null;
                kind: string;
            }>("SELECT * FROM payment_plans WHERE order_id = ?", result.orderId);
            expect(plan.total_amount_minor).toBe(TOTAL_MINOR);
            expect(plan.deposit_amount_minor).toBe(DEPOSIT_MINOR);
            expect(plan.balance_due_minor).toBe(BALANCE_MINOR);
            expect(plan.qualifying_merchandise_minor).toBe(QUALIFYING_MINOR);
            expect(plan.qualifying_product_ids).toBe(JSON.stringify(["p_mug"]));
            expect(plan.cod_deposit_amount).toBe(DEPOSIT_MINOR);
            expect(plan.percent).toBe(25);
            expect(plan.kind).toBe("manual");

            // The persisted discount facts: the platform's allocation and the
            // app's own discount, both on the same order.
            const allocations = fixture.all<{ target: string; discount_amount_minor: number }>(
                "SELECT target, discount_amount_minor FROM order_discount_allocations WHERE order_id = ?",
                result.orderId,
            );
            expect(allocations.reduce((total, row) => total + row.discount_amount_minor, 0)).toBe(PLATFORM_DISCOUNT_MINOR);
            const appFacts = fixture.all<{ data: string }>(
                "SELECT data FROM order_events WHERE order_id = ? AND kind = 'app_discount'",
                result.orderId,
            );
            expect(appFacts).toHaveLength(1);
            const fact = JSON.parse(appFacts[0]!.data) as { pluginId: string; amountMinor: number; currencyCode: string };
            expect(fact.pluginId).toBe("app_discount");
            expect(fact.amountMinor).toBe(APP_DISCOUNT_MINOR);
            expect(fact.currencyCode).toBe("BDT");
        } finally {
            fixture.close();
        }
    });
});
