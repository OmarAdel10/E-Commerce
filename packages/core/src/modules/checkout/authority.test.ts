import { describe, expect, it } from "vitest";
import { assertStorefrontCheckoutAuthorityRevision, createStorefrontCheckoutAuthorityBatchReadPlan } from "./authority";
import { ValidationError } from "@scalius/core/errors";
import { createGiftCardCheckoutFixture, DELIVERY, line } from "../../testing/gift-card-checkout";
import { checkoutDocument } from "../settings";

describe("assertStorefrontCheckoutAuthorityRevision — revision guard", () => {
    it("passes when current equals original", () => {
        expect(() => assertStorefrontCheckoutAuthorityRevision(5, 5)).not.toThrow();
    });

    it("throws ValidationError when current differs from original", () => {
        expect(() => assertStorefrontCheckoutAuthorityRevision(6, 5)).toThrow(ValidationError);
    });

    it("throws with checkout-changed message on mismatch", () => {
        expect(() => assertStorefrontCheckoutAuthorityRevision(6, 5)).toThrow(
            "Checkout details changed while the order was being placed. Return to your cart to review them and try again.",
        );
    });

    it("passes with zero revision", () => {
        expect(() => assertStorefrontCheckoutAuthorityRevision(0, 0)).not.toThrow();
    });

    it("passes with large matching revisions", () => {
        expect(() => assertStorefrontCheckoutAuthorityRevision(1000000, 1000000)).not.toThrow();
    });
});

describe("createStorefrontCheckoutAuthorityBatchReadPlan — checkout settings", () => {
    it("projects the default product deposit policy from the checkout settings", async () => {
        const fixture = createGiftCardCheckoutFixture();
        try {
            await checkoutDocument.write(fixture.db, { codDepositDefaultProductPolicy: "selected" });

            const plan = createStorefrontCheckoutAuthorityBatchReadPlan(fixture.db, [{
                items: [line("p_mug", "v_mug", 1, 300)],
                inventoryPool: "regular",
                shippingCountryCode: "BD",
                city: DELIVERY.city,
                zone: DELIVERY.zone,
                shippingMethodId: DELIVERY.shippingMethodId,
            }]);
            const results = await fixture.db.batch(plan.statements as never);
            const [snapshot] = await plan.resolve(results);

            expect(snapshot?.checkoutSettings.codDepositDefaultProductPolicy).toBe("selected");
        } finally {
            fixture.close();
        }
    });
});
