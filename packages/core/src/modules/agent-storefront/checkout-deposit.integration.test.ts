import { describe, expect, it, vi } from "vitest";
import { createGiftCardCheckoutFixture, DELIVERY } from "../../testing/gift-card-checkout";
import { checkoutDocument, paymentMethodsDocument } from "../settings";
import { submitAgentStorefrontCheckout } from "./buyer-workflow";
import { quoteAgentStorefrontCheckout } from "./service";
import { NO_CHECKOUT_APP_FUNCTIONS, type CheckoutAppFunctions } from "../checkout";
import { getAgentStorefrontReceipt } from "./account-workflow";

describe("agent storefront manual COD deposit", () => {
  it("discloses the cash split and fences the committed plan to reviewed instructions", async () => {
    const grantId = "agr_coddepositgrant00001";
    const contextId = "asc_coddepositorder00001";
    const fixture = createGiftCardCheckoutFixture();
    try {
      fixture.sqlite.prepare(`
        INSERT INTO agent_grants (id, kind, resource, label, preset, risk_ceiling, status, expires_at)
        VALUES (?, 'pat', 'storefront', 'Checkout tests', 'operator', 'write', 'active', unixepoch() + 3600)
      `).run(grantId);
      fixture.sqlite.prepare(`
        INSERT INTO agent_storefront_contexts (
          id, grant_id, cart_json, country_code, city_id, zone_id, shipping_method_id, expires_at
        ) VALUES (?, ?, ?, 'BD', ?, ?, ?, unixepoch() + 3600)
      `).run(contextId, grantId, JSON.stringify([{ variantId: "v_mug", quantity: 1 }]),
        DELIVERY.city, DELIVERY.zone, DELIVERY.shippingMethodId);
      await checkoutDocument.write(fixture.db, {
        checkoutMode: "guest_cod_only",
        codDepositEnabled: true,
        codDepositAmount: 100,
        codDepositInstructions: "Original transfer instructions",
      });
      const customerPhone = "+8801712345678";
      const hideCodApp: CheckoutAppFunctions = {
        ...NO_CHECKOUT_APP_FUNCTIONS,
        points: new Set(["checkout.payment_methods"]),
        run: vi.fn().mockResolvedValue([{ pluginId: "checkout-test", appName: "Checkout test", priority: 1,
          output: { operations: [{ op: "hide", methodId: "cod" }] } }]),
      };
      const hidden = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        customerPhone, cod: true, apps: hideCodApp,
      });
      expect(hidden.paymentMethods).toEqual([]);
      expect(hidden.manualCodDeposit).toBeNull();

      const submit = (quoteFingerprint: string) => submitAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        expectedRevision: hidden.contextRevision,
        expectedQuoteFingerprint: quoteFingerprint,
        idempotencyKey: "test-manual-deposit",
        customerName: "Checkout Test",
        customerPhone,
        customerEmail: null,
        shippingAddress: DELIVERY.shippingAddress,
        notes: null,
        paymentMethod: "cod",
      }, { requestUrl: "https://example.test/checkout" });
      await expect(submit(hidden.quoteFingerprint)).rejects.toMatchObject({ code: "agent_storefront_checkout_quote_conflict" });
      expect(fixture.one("SELECT count(*) AS count FROM orders").count).toBe(0);

      const reviewed = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, { customerPhone, cod: true });
      expect(reviewed.manualCodDeposit).toMatchObject({ depositMinor: 10000, balanceMinor: 26000 });
      await checkoutDocument.write(fixture.db, { codDepositInstructions: "New transfer instructions" });
      await expect(submit(reviewed.quoteFingerprint)).rejects.toMatchObject({ code: "agent_storefront_checkout_quote_conflict" });
      expect(fixture.one("SELECT count(*) AS count FROM orders").count).toBe(0);

      const refreshed = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, { customerPhone, cod: true });
      expect(refreshed.manualCodDeposit).toMatchObject({ depositMinor: 10000, balanceMinor: 26000 });
      const placed = await submit(refreshed.quoteFingerprint);
      expect(placed.response.paymentMethod).toBe("cod");
      expect(fixture.one("SELECT deposit_amount_minor, balance_due_minor, instructions FROM payment_plans")).toEqual({
        deposit_amount_minor: 10000, balance_due_minor: 26000, instructions: "New transfer instructions",
      });
      const receipt = () => getAgentStorefrontReceipt(fixture.db, grantId, contextId, placed.response.orderId);
      await expect(receipt()).resolves.toMatchObject({
        paymentPlan: {
          kind: "manual", status: "pending", depositAmount: 100, balanceDue: 260,
          instructions: "New transfer instructions",
        },
      });
      await expect(getAgentStorefrontReceipt(fixture.db, "agr_anothergrant00000001", contextId, placed.response.orderId))
        .rejects.toMatchObject({ status: 403 });
      fixture.sqlite.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(placed.response.orderId);
      await expect(receipt()).resolves.toMatchObject({
        paymentPlan: { status: "cancelled", instructions: null, contactSnapshot: null },
      });
    } finally {
      fixture.close();
    }
  });

  it("rejects an agent quote after an equal-value product policy swap", async () => {
    const grantId = "agr_codpolicyswapgrant01";
    const contextId = "asc_codpolicyswaporder01";
    // A second physical product at the mug's price, so an equal-value
    // required/exempt swap keeps the deposit and the balance identical.
    const fixture = createGiftCardCheckoutFixture(`
      INSERT INTO products (id, name, slug, price_minor, is_active)
        VALUES ('p_cup', 'Cup', 'cup', 30000, 1);
      INSERT INTO product_variants
        (id, product_id, sku, price_minor, stock, reserved_stock, stock_version, is_default, track_inventory, fulfillment_kind)
        VALUES ('v_cup', 'p_cup', 'CUP-1', 30000, 200, 0, 0, 1, 1, 'physical');
    `);
    try {
      fixture.sqlite.prepare(`
        INSERT INTO agent_grants (id, kind, resource, label, preset, risk_ceiling, status, expires_at)
        VALUES (?, 'pat', 'storefront', 'Checkout tests', 'operator', 'write', 'active', unixepoch() + 3600)
      `).run(grantId);
      fixture.sqlite.prepare(`
        INSERT INTO agent_storefront_contexts (
          id, grant_id, cart_json, country_code, city_id, zone_id, shipping_method_id, expires_at
        ) VALUES (?, ?, ?, 'BD', ?, ?, ?, unixepoch() + 3600)
      `).run(contextId, grantId, JSON.stringify([
        { variantId: "v_mug", quantity: 1 },
        { variantId: "v_cup", quantity: 1 },
      ]), DELIVERY.city, DELIVERY.zone, DELIVERY.shippingMethodId);

      fixture.sqlite.prepare("UPDATE products SET cod_deposit_policy = 'required' WHERE id = 'p_mug'").run();
      fixture.sqlite.prepare("UPDATE products SET cod_deposit_policy = 'exempt' WHERE id = 'p_cup'").run();
      await checkoutDocument.write(fixture.db, {
        checkoutMode: "guest_cod_only",
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: 50,
        codDepositDefaultProductPolicy: "selected",
      });

      const customerPhone = "+8801712345678";
      const quote = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        customerPhone, cod: true,
      });
      // Mug qualifies (30000 minor), cup does not: deposit 5000, balance
      // 36000 + 30000 - 5000 = 61000.
      expect(quote.manualCodDeposit).toMatchObject({ depositMinor: 5000, balanceMinor: 61000 });

      // Swap the policies: the qualifying value stays 30000 and the deposit
      // stays 5000, but the qualifying product set changes, so the reviewed
      // quote no longer describes the order.
      fixture.sqlite.prepare("UPDATE products SET cod_deposit_policy = 'exempt' WHERE id = 'p_mug'").run();
      fixture.sqlite.prepare("UPDATE products SET cod_deposit_policy = 'required' WHERE id = 'p_cup'").run();
      await expect(submitAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        expectedRevision: quote.contextRevision,
        expectedQuoteFingerprint: quote.quoteFingerprint,
        idempotencyKey: "test-equal-value-policy-swap",
        customerName: "Checkout Test",
        customerPhone,
        customerEmail: null,
        shippingAddress: DELIVERY.shippingAddress,
        notes: null,
        paymentMethod: "cod",
      }, { requestUrl: "https://example.test/checkout" })).rejects.toMatchObject({
        code: "agent_storefront_checkout_quote_conflict",
      });
      expect(fixture.one("SELECT count(*) AS count FROM orders").count).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("offers no cash and no deposit when the store switched the cash method off", async () => {
    const grantId = "agr_codcashoffgrant00001";
    const contextId = "asc_codcashofforder00001";
    const fixture = createGiftCardCheckoutFixture();
    try {
      fixture.sqlite.prepare(`
        INSERT INTO agent_grants (id, kind, resource, label, preset, risk_ceiling, status, expires_at)
        VALUES (?, 'pat', 'storefront', 'Checkout tests', 'operator', 'write', 'active', unixepoch() + 3600)
      `).run(grantId);
      fixture.sqlite.prepare(`
        INSERT INTO agent_storefront_contexts (
          id, grant_id, cart_json, country_code, city_id, zone_id, shipping_method_id, expires_at
        ) VALUES (?, ?, ?, 'BD', ?, ?, ?, unixepoch() + 3600)
      `).run(contextId, grantId, JSON.stringify([{ variantId: "v_mug", quantity: 1 }]),
        DELIVERY.city, DELIVERY.zone, DELIVERY.shippingMethodId);
      // The deposit is on, but the store enables a card method it has no
      // credentials for: no method is usable, so cash is off in this store.
      await checkoutDocument.write(fixture.db, {
        checkoutMode: "guest_cod_only",
        codDepositEnabled: true,
        codDepositAmount: 100,
      });
      await paymentMethodsDocument.write(fixture.db, { enabledMethods: ["stripe"] } as never);

      const customerPhone = "+8801712345678";
      const quote = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        customerPhone, cod: true,
      });
      // No cash is on offer, so the quote carries no deposit terms.
      expect(quote.manualCodDeposit).toBeNull();

      // A cash order is refused: the store does not offer cash any more.
      await expect(submitAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        expectedRevision: quote.contextRevision,
        expectedQuoteFingerprint: quote.quoteFingerprint,
        idempotencyKey: "test-cash-switched-off",
        customerName: "Checkout Test",
        customerPhone,
        customerEmail: null,
        shippingAddress: DELIVERY.shippingAddress,
        notes: null,
        paymentMethod: "cod",
      }, { requestUrl: "https://example.test/checkout" })).rejects.toMatchObject({
        status: 503,
        code: "service_unavailable",
      });
      expect(fixture.one("SELECT count(*) AS count FROM orders").count).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("applies product-level COD deposit policies through quoteAgentStorefrontCheckout", async () => {
    const grantId = "agr_codproducttest000001";
    const contextId = "asc_codproducttest000001";
    const fixture = createGiftCardCheckoutFixture();
    try {
      // Seed products with different deposit policies
      fixture.sqlite.prepare(`
        INSERT INTO agent_grants (id, kind, resource, label, preset, risk_ceiling, status, expires_at)
        VALUES (?, 'pat', 'storefront', 'Checkout tests', 'operator', 'write', 'active', unixepoch() + 3600)
      `).run(grantId);
      fixture.sqlite.prepare(`
        INSERT INTO agent_storefront_contexts (
          id, grant_id, cart_json, country_code, city_id, zone_id, shipping_method_id, expires_at
        ) VALUES (?, ?, ?, 'BD', ?, ?, ?, unixepoch() + 3600)
      `).run(contextId, grantId, JSON.stringify([
        { variantId: "v_mug", quantity: 1 },
        { variantId: "v_svc", quantity: 1 },
      ]), DELIVERY.city, DELIVERY.zone, DELIVERY.shippingMethodId);

      // mug=required, svc=exempt -> only mug contributes to deposit basis.
      // One statement per prepare(): node:sqlite compiles only the first
      // statement of a prepared string, so the second update would never run.
      fixture.sqlite.prepare(`
        UPDATE products SET cod_deposit_policy = 'required' WHERE id = 'p_mug';
      `).run();
      fixture.sqlite.prepare(`
        UPDATE products SET cod_deposit_policy = 'exempt' WHERE id = 'p_svc';
      `).run();

      await checkoutDocument.write(fixture.db, {
        checkoutMode: "guest_cod_only",
        codDepositEnabled: true,
        codDepositMode: "percentage",
        codDepositPercent: 25,
        codDepositInstructions: "Pay 25 percent",
        codDepositDefaultProductPolicy: "selected",
      });

      const customerPhone = "+8801712345678";
      const quote = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        customerPhone, cod: true,
      });

      // mug (required, 30000 minor = 300 BDT) contributes to deposit basis
      // svc (exempt) does not contribute
      // Deposit = 25 percent of the qualifying merchandise = 25 percent of
      // 30000 = 7500. The exempt service in the basis would make it 20000.
      expect(quote.manualCodDeposit).toMatchObject({
        depositMinor: 7500,
        // Order total = mug 30000 + svc 50000 + shipping 6000 = 86000
        balanceMinor: 78500,
      });

      // The committed plan must record the qualifying basis, so a leak of the
      // exempt service into the basis cannot pass unnoticed.
      const placed = await submitAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        expectedRevision: quote.contextRevision,
        expectedQuoteFingerprint: quote.quoteFingerprint,
        idempotencyKey: "test-product-policy-deposit",
        customerName: "Checkout Test",
        customerPhone,
        customerEmail: null,
        shippingAddress: DELIVERY.shippingAddress,
        notes: null,
        paymentMethod: "cod",
      }, { requestUrl: "https://example.test/checkout" });
      expect(placed.response.paymentMethod).toBe("cod");
      expect(fixture.one("SELECT deposit_amount_minor, balance_due_minor, total_amount_minor, qualifying_merchandise_minor, qualifying_product_ids, cod_deposit_amount FROM payment_plans"))
        .toEqual({
          deposit_amount_minor: 7500,
          balance_due_minor: 78500,
          total_amount_minor: 86000,
          qualifying_merchandise_minor: 30000,
          qualifying_product_ids: '["p_mug"]',
          cod_deposit_amount: 7500,
        });
    } finally {
      fixture.close();
    }
  });

  it("offers no cash on delivery for an Egyptian delivery priced in BDT", async () => {
    const grantId = "agr_codcurrencygrant0001";
    const contextId = "asc_codcurrencyorder0001";
    const fixture = createGiftCardCheckoutFixture(`
      INSERT INTO markets (id, handle, name, status, is_backup, price_mode)
        VALUES ('mkt_eg', 'egypt', 'Egypt', 'active', 0, 'fixed');
      INSERT INTO market_countries (country_code, market_id) VALUES ('EG', 'mkt_eg');
      INSERT INTO market_presences (id, market_id, kind, value, locale)
        VALUES ('mkp_eg', 'mkt_eg', 'subfolder', 'en-eg', 'en');
      INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active)
        VALUES ('city_eg_cairo', 'Cairo', 'EG', 1, NULL, '{}', '{}', 1),
               ('zone_eg_cairo', 'Cairo Governorate', 'EG', 2, 'city_eg_cairo', '{}', '{}', 1);
      INSERT INTO delivery_zones (id, name) VALUES ('dz_eg', 'Egypt');
      INSERT INTO delivery_zone_regions (country_code, zone_id) VALUES ('EG', 'dz_eg');
      INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id)
        VALUES ('m_ship_eg', 'Standard', 10000, 'delivery', 'dz_eg');
    `);
    try {
      fixture.sqlite.prepare(`
        INSERT INTO agent_grants (id, kind, resource, label, preset, risk_ceiling, status, expires_at)
          VALUES (?, 'pat', 'storefront', 'Checkout tests', 'operator', 'write', 'active', unixepoch() + 3600)
      `).run(grantId);
      fixture.sqlite.prepare(`
        INSERT INTO agent_storefront_contexts (
          id, grant_id, cart_json, country_code, city_id, zone_id, shipping_method_id, expires_at
        ) VALUES (?, ?, ?, 'EG', ?, ?, ?, unixepoch() + 3600)
      `).run(contextId, grantId, JSON.stringify([{ variantId: "v_mug", quantity: 1 }]),
        "city_eg_cairo", "zone_eg_cairo", "m_ship_eg");
      await checkoutDocument.write(fixture.db, {
        checkoutMode: "guest_cod_only",
        codDepositEnabled: true,
        codDepositAmount: 100,
      });

      const customerPhone = "+201234567890";
      const quote = await quoteAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        customerPhone, cod: true,
      });
      // Cash is collected in Egypt, in EGP: an order priced in BDT cannot be
      // settled in cash there, so no cash and no deposit are offered.
      expect(quote.paymentMethods).not.toContain("cod");
      expect(quote.manualCodDeposit).toBeNull();

      await expect(submitAgentStorefrontCheckout(fixture.db, grantId, contextId, {
        expectedRevision: quote.contextRevision,
        expectedQuoteFingerprint: quote.quoteFingerprint,
        idempotencyKey: "test-eg-bdt-cod",
        customerName: "Checkout Test",
        customerPhone,
        customerEmail: null,
        shippingAddress: "Flat 4, Nile Tower, Cairo",
        notes: null,
        paymentMethod: "cod",
      }, { requestUrl: "https://example.test/checkout" })).rejects.toMatchObject({
        status: 400,
        code: "validation_error",
      });
      expect(fixture.one("SELECT count(*) AS count FROM orders").count).toBe(0);
    } finally {
      fixture.close();
    }
  });
});
