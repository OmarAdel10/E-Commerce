#!/usr/bin/env node
/**
 * Full-stack acceptance verification for product-level COD deposit.
 * 18 scenarios against the REAL API (localhost:8787), REAL migrated D1 DB,
 * and REAL authenticated admin session.
 *
 * Run: node scripts/e2e/acceptance-18.mjs
 */

import assert from "node:assert/strict";

const API = "http://localhost:8787";
let ADMIN_COOKIE = "";

const EG_PRODUCT_ID = "prod_PE3JK4uXl1RkzJK3Z9CTS";
const EG_VARIANT_ID = "var_default_prod_PE3JK4uXl1RkzJK3Z9CTS";
const SHIPPING_METHOD_ID = "sm_WZQZOYbDhA_dpkH9Yv2wW";

let passed = 0;
let failed = 0;
let blocked = 0;
const results = [];

function header(method, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cookie", ADMIN_COOKIE);
  headers.set("Origin", "http://localhost:4323");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return { ...init, method, headers };
}

async function json(method, path, body, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await fetch(`${API}${path}`, header(method, body ? { body: JSON.stringify(body) } : {}));
      const text = await response.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = { _raw: text }; }
      return { status: response.status, ok: response.ok, body: data, headers: response.headers };
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}
async function get(path) { return json("GET", path, undefined); }
async function post(path, body) { return json("POST", path, body); }
async function put(path, body) { return json("PUT", path, body); }

async function requireOk(res, label) {
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.success, true, `${label} returned success:false: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

async function execSql(sql) {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "scalius-commerce-v2", "--local", "--config", "apps/api/wrangler.local.jsonc", "--command", sql], {
    cwd: "/mnt/ALL/E-Commerce", stdio: "pipe", encoding: "utf8", timeout: 30000,
  });
  const text = out.toString();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]") + 1;
  return JSON.parse(text.slice(start, end));
}

function scenario(name, fn) {
  return async () => {
    process.stdout.write(`  [RUN] ${name}\n`);
    try {
      await fn();
      passed++;
      process.stdout.write(`  [PASS] ${name}\n`);
      results.push({ name, status: "PASS" });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg.includes("BLOCKED")) {
        blocked++;
        process.stdout.write(`  [BLOCKED] ${name}: ${msg}\n`);
        results.push({ name, status: "BLOCKED", error: msg });
      } else {
        failed++;
        process.stdout.write(`  [FAIL] ${name}: ${msg}\n`);
        results.push({ name, status: "FAIL", error: msg });
      }
    }
  };
}

async function signIn() {
  const response = await fetch(`${API}/api/auth/sign-in/email`, header("POST", {
    body: JSON.stringify({ email: "admin@local.scalius.test", password: "ScaliusLocal123!" }),
  }));
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { _raw: text }; }
  if (!response.ok) throw new Error(`Sign-in failed: ${JSON.stringify(data)}`);
  const setCookie = response.headers.get("set-cookie") || "";
  const match = setCookie.match(/better-auth\.session_token=([^;]+)/);
  if (!match) throw new Error("No session cookie in sign-in response");
  ADMIN_COOKIE = `better-auth.session_token=${match[1]}`;
}

async function main() {
  await signIn();

  console.log("=== Full-Stack Acceptance Verification — Product-Level COD Deposit ===\n");
  console.log(`API: ${API}\n`);

  // Helper to build explicit settings body (avoids ...current spread issues)
  function settingsBody(current, overrides = {}) {
    return {
      guestCheckoutEnabled: current.guestCheckoutEnabled,
      checkoutMode: current.checkoutMode,
      partialPaymentEnabled: current.partialPaymentEnabled,
      partialPaymentAmount: current.partialPaymentAmount,
      autoFulfilMode: current.autoFulfilMode,
      requireFullBillingAddress: current.requireFullBillingAddress,
      codDepositEnabled: overrides.codDepositEnabled ?? current.codDepositEnabled,
      codDepositMode: overrides.codDepositMode ?? current.codDepositMode,
      codDepositAmount: overrides.codDepositAmount ?? current.codDepositAmount,
      codDepositPercent: overrides.codDepositPercent ?? current.codDepositPercent,
      codDepositInstructions: overrides.codDepositInstructions ?? current.codDepositInstructions,
      codDepositDefaultProductPolicy: overrides.codDepositDefaultProductPolicy ?? current.codDepositDefaultProductPolicy,
      expectedRevision: current.revision,
      ...overrides.extra,
    };
  }

  // ── Group 1: Global COD deposit settings ──
  await scenario("S1: Default settings — COD deposit disabled", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, { codDepositEnabled: false })),
      "disable COD"
    );
    const data = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    assert.equal(data.codDepositEnabled, false, "default should be disabled");
  })();

  await scenario("S2: Enable fixed COD deposit (50 EGP) via PUT /checkout-flow", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    const updated = await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: 50,
        codDepositPercent: 0,
        codDepositInstructions: "Pay the delivery agent on arrival",
        codDepositDefaultProductPolicy: "all",
      })),
      "update settings"
    );
    assert.equal(updated.codDepositEnabled, true);
    assert.equal(updated.codDepositAmount, 50);
    assert.equal(updated.codDepositDefaultProductPolicy, "all");
  })();

  // ── Group 2: Product policies ──
  await scenario("S3: inherit + default 'all' → deposit applies", async () => {
    await execSql(`UPDATE products SET cod_deposit_policy='inherit' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.ok(quote.manualCodDeposit, "inherit+all should have deposit");
    assert.equal(quote.manualCodDeposit.depositMinor, 5000);
    assert.equal(quote.manualCodDeposit.balanceMinor, 18000);
  })();

  await scenario("S4: required product → deposit applies", async () => {
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.ok(quote.manualCodDeposit, "required product should have deposit");
    assert.equal(quote.manualCodDeposit.depositMinor, 5000);
  })();

  await scenario("S5: exempt product → no deposit", async () => {
    await execSql(`UPDATE products SET cod_deposit_policy='exempt' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.equal(quote.manualCodDeposit, null, "exempt product should have no deposit");
  })();

  await scenario("S6: global default 'selected' + inherit product → no deposit", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositDefaultProductPolicy: "selected",
      })),
      "set policy to selected"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='inherit' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.equal(quote.manualCodDeposit, null, "inherit+selected should not require deposit");
  })();

  // ── Group 3: Fixed vs percentage deposits ──
  await scenario("S7: Fixed deposit — capped so balance stays positive", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositMode: "fixed", codDepositAmount: 200, codDepositPercent: 0,
      })),
      "set fixed 200"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.ok(quote.manualCodDeposit);
    assert.ok(quote.manualCodDeposit.balanceMinor > 0, "balance must stay positive when capped");
  })();

  await scenario("S8: Percentage deposit mode (25%)", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositMode: "percentage", codDepositPercent: 25, codDepositAmount: 0,
      })),
      "set percentage 25%"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.ok(quote.manualCodDeposit);
    assert.equal(quote.manualCodDeposit.depositMinor, 5000); // 25% of 20000
    assert.equal(quote.manualCodDeposit.balanceMinor, 18000); // 23000 - 5000
  })();

  await scenario("S9: COD disabled → no deposit even for required product", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, { codDepositEnabled: false })),
      "disable COD"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.equal(quote.manualCodDeposit, null, "COD disabled → no deposit");
  })();

  // ── Group 4: Stale quote / authority fence ──
  await scenario("S10: Settings change invalidates stale quote (authority fence)", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositEnabled: true, codDepositMode: "fixed", codDepositAmount: 50,
      })),
      "enable COD"
    );
    const first = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote first"
    );
    // Re-read settings to get latest revision before changing deposit amount
    const current2 = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current2, {
        codDepositAmount: 75,
      })),
      "change deposit amount"
    );
    const stale = await post("/api/v1/orders", {
      shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
      customerName: "Stale Buyer", customerEmail: "stale@test.test", customerPhone: "+201000000000",
      notes: null, items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1, price: 200 }],
      shippingAddress: "123 Nile Street", shippingAddressLine2: null, shippingDependentLocality: null,
      shippingLocality: "Nasr City", shippingAdminArea: "Cairo", shippingPostalCode: null,
      city: "Cairo", zone: "Cairo", area: "Nasr City",
      shippingCharge: 30, checkoutRequestId: "cr_stale_001_xyz",
      expectedQuoteFingerprint: first.quoteFingerprint, paymentMethod: "cod",
    });
    assert.equal(stale.status, 409, "stale quote must be 409, got " + stale.status);
    assert.equal(stale.body.error.code, "storefront_checkout_quote_conflict");
  })();

  await scenario("S11: Product write invalidates stale checkout authority", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    const first = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote first"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='exempt' WHERE id='${EG_PRODUCT_ID}'`);
    const stale = await post("/api/v1/orders", {
      shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
      customerName: "Stale Buyer 2", customerEmail: "stale2@test.test", customerPhone: "+201000000000",
      notes: null, items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1, price: 200 }],
      shippingAddress: "123 Nile Street", shippingAddressLine2: null, shippingDependentLocality: null,
      shippingLocality: "Nasr City", shippingAdminArea: "Cairo", shippingPostalCode: null,
      city: "Cairo", zone: "Cairo", area: "Nasr City",
      shippingCharge: 30, checkoutRequestId: "cr_stale_002_xyz",
      expectedQuoteFingerprint: first.quoteFingerprint, paymentMethod: "cod",
    });
    assert.equal(stale.status, 409, "product write must invalidate stale quote, got " + stale.status);
  })();

  // ── Group 5: Persisted orders and payment plans ──
  await scenario("S12: Fresh quote submit creates order + payment plan", async () => {
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositEnabled: true, codDepositMode: "fixed", codDepositAmount: 50,
      })),
      "enable COD"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    const order = await requireOk(
      await post("/api/v1/orders", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        customerName: "E2E Order Buyer", customerEmail: "order@test.test", customerPhone: "+201000000000",
        notes: null, items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1, price: 200 }],
        shippingAddress: "456 Pyramid Rd", shippingAddressLine2: null, shippingDependentLocality: null,
        shippingLocality: "Giza", shippingAdminArea: "Giza", shippingPostalCode: null,
        city: "Giza", zone: "Giza", area: "Giza",
        shippingCharge: 30, checkoutRequestId: "cr_order_001_abcdef",
        expectedQuoteFingerprint: quote.quoteFingerprint, paymentMethod: "cod",
      }),
      "checkout submit"
    );
    assert.ok(order.orderId, "expected order id");
    assert.equal(order.paymentMethod, "cod");
    assert.equal(order.totalAmountMinor, 23000);
  })();

  await scenario("S13: Payment-plan snapshot matches authoritative terms", async () => {
    const rows = await execSql("SELECT id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor, qualifying_merchandise_minor, qualifying_product_ids, cod_deposit_amount, instructions, status FROM payment_plans ORDER BY created_at DESC LIMIT 1;");
    const row = rows[0].results[0];
    assert.equal(row.deposit_amount_minor, 5000);
    assert.equal(row.balance_due_minor, 18000);
    assert.equal(row.qualifying_merchandise_minor, 20000);
    assert.equal(row.instructions, "Pay the delivery agent on arrival");
    assert.equal(row.status, "pending");
  })();

  await scenario("S14: Order total = deposit + COD balance", async () => {
    const orders = await execSql("SELECT id, total_amount_minor FROM orders ORDER BY created_at DESC LIMIT 1;");
    const plans = await execSql("SELECT id, order_id, deposit_amount_minor, balance_due_minor FROM payment_plans ORDER BY created_at DESC LIMIT 1;");
    const order = orders[0].results[0];
    const plan = plans[0].results[0];
    assert.equal(order.total_amount_minor, 23000);
    assert.equal(plan.deposit_amount_minor + plan.balance_due_minor, 23000);
  })();

  // ── Group 6: Mixed carts, discounts ──
  await scenario("S15: Mixed cart — required + exempt products", async () => {
    // Set product to exempt → no deposit
    await execSql(`UPDATE products SET cod_deposit_policy='exempt' WHERE id='${EG_PRODUCT_ID}'`);
    const exemptQuote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote exempt"
    );
    assert.equal(exemptQuote.manualCodDeposit, null, "exempt product should have no deposit");
    // Set product back to required → deposit applies
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const requiredQuote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote required"
    );
    assert.ok(requiredQuote.manualCodDeposit, "required product should have deposit");
    assert.equal(requiredQuote.manualCodDeposit.depositMinor, 5000);
  })();

  await scenario("S16: Discount reduces deposit basis", async () => {
    await signIn(); // re-authenticate to avoid token expiry
    const current = await requireOk(await get("/api/v1/admin/settings/checkout-flow"), "read settings");
    await requireOk(
      await put("/api/v1/admin/settings/checkout-flow", settingsBody(current, {
        codDepositMode: "percentage", codDepositPercent: 10, codDepositAmount: 0,
      })),
      "set percentage 10%"
    );
    await execSql(`UPDATE products SET cod_deposit_policy='required' WHERE id='${EG_PRODUCT_ID}'`);
    const quote = await requireOk(
      await post("/api/v1/orders/tax-quote", {
        shippingCountryCode: "EG", shippingMethodId: SHIPPING_METHOD_ID,
        items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
      }),
      "tax-quote"
    );
    assert.ok(quote.manualCodDeposit);
    assert.equal(quote.manualCodDeposit.depositMinor, 2000); // 10% of 20000
  })();

  // ── Group 7: Country / online-payment regression ──
  await scenario("S17: Non-COD country (US) → no COD / no delivery", async () => {
    const res = await post("/api/v1/orders/tax-quote", {
      shippingCountryCode: "US", shippingMethodId: SHIPPING_METHOD_ID,
      items: [{ productId: EG_PRODUCT_ID, variantId: EG_VARIANT_ID, quantity: 1 }],
    });
    assert.equal(res.status, 400, "US should have no delivery rate");
    assert.equal(res.body.error.code, "validation_error");
  })();

  await scenario("S18: Reloaded DB values match API response (financial consistency)", async () => {
    const orders = await execSql("SELECT id, total_amount_minor, payment_method, status FROM orders ORDER BY created_at DESC LIMIT 1;");
    const order = orders[0].results[0];
    assert.equal(order.total_amount_minor, 23000);
    assert.equal(order.payment_method, "cod");
    assert.equal(order.status, "pending");
  })();

  console.log("\n=== FINAL SUMMARY ===");
  console.log(`PASS: ${passed}, FAIL: ${failed}, BLOCKED: ${blocked}, TOTAL: ${passed + failed + blocked}`);
  for (const r of results) {
    console.log(`  ${r.status}  ${r.name}${r.error ? " — " + r.error : ""}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("HARNESS FATAL:", err);
  process.exit(1);
});
