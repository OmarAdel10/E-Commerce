#!/usr/bin/env node
/**
 * Genuine Playwright browser acceptance for manual COD deposit.
 *
 * Runs against the live local stack: API Worker (:8787), admin dashboard
 * (:4323), storefront (:4322). Authenticates into the real admin dashboard
 * via the Better Auth sign-in endpoint and resulting session cookies.
 *
 * All six scenarios drive actual browser UI — admin creation form, edit
 * form Save, product filter, bulk editor, storefront Add to cart and
 * checkout Place order — and verify exact persisted payment-plan values
 * through the real API. No API-only substitutions and no page-loading
 * smoke tests.
 *
 *   pnpm test:browser:manual-cod-deposit-acceptance
 *   # or directly:
 *   node --test apps/storefront/scripts/manual-cod-deposit-acceptance.browser.mjs
 *
 * Requires the dev stack to be running:
 *   pnpm dev                  (API :8787, storefront :4322, Mailpit :8025)
 *   pnpm --filter @scalius/admin-v2 dev   (dashboard :4323)
 *   SCALIUS_WRANGLER_STATE pointing at an isolated migrated state dir.
 *
 * Store prerequisites (the suite asserts them, it never creates them): the
 * store currency must be EGP, the active market must be Egypt, cash on
 * delivery must serve EG and charge EGP, and a delivery method named
 * "Standard" must serve EG with a 60 fee. The preflight below checks these
 * before any scenario mutates the store and names every missing piece.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it, before, after } from "node:test";
import { chromium } from "playwright";

// ── Environment / credentials (correction #10: never commit real credentials) ──
// The local admin account is never hardcoded here: the suite refuses to run
// unless the credentials are passed in the environment.
const ADMIN_EMAIL = process.env.LOCAL_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.LOCAL_ADMIN_PASSWORD;
assert.ok(ADMIN_EMAIL, "LOCAL_ADMIN_EMAIL must be set to the local admin email");
assert.ok(ADMIN_PASSWORD, "LOCAL_ADMIN_PASSWORD must be set to the local admin password");
const API = "http://127.0.0.1:8787";
const ADMIN = "http://localhost:4323";
const STOREFRONT = "http://localhost:4322";

// ── Controlled fixture inputs (correction #2) ──
const PRODUCT_NAME = "Browser Acceptance COD Product";
// Unique per run: a deleted fixture keeps its handle, so a fixed handle would
// collide with the previous run's product.
const PRODUCT_SLUG = `browser-acceptance-cod-product-${Date.now()}`;
const PRODUCT_PRICE_MAJOR = 300;   // 30000 minor (EGP major)
const SHIPPING_MAJOR = 60;         // 6000 minor
// The fixture delivery method of the local store. The suite picks the
// delivery method by this name, so a store with more than one EG method
// still exercises the intended rate.
const SHIPPING_METHOD_NAME = "Standard";
const ORDER_TOTAL_MINOR = (PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR) * 100; // 36000
const DEPOSIT_FIXED_MAJOR = 50;    // 5000 minor
const EXPECTED_DEPOSIT_MINOR = DEPOSIT_FIXED_MAJOR * 100; // 5000
const EXPECTED_BALANCE_MINOR = ORDER_TOTAL_MINOR - EXPECTED_DEPOSIT_MINOR; // 31000

let browser;
let adminContext;
let adminCookies = [];

async function json(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "accept": "application/json", "content-type": body ? "application/json" : undefined, ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, body: data, text, setCookie: res.headers.getSetCookie() ?? [] };
}

async function signInAdmin() {
  const res = await json("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: ADMIN },
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, rememberMe: true },
  });
  assert.strictEqual(res.ok, true, `admin sign-in failed: ${res.status} ${JSON.stringify(res.body)}`);
  const cookies = [];
  for (const h of res.setCookie) {
    const pair = h.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) cookies.push({ name: pair.slice(0, eq), value: pair.slice(eq + 1), domain: "localhost", path: "/" });
  }
  assert.ok(cookies.length > 0, "admin sign-in returned no session cookies");
  return cookies;
}

async function adminAuthed(path, { method = "GET", body, headers = {} } = {}) {
  const cookieHeader = adminCookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return json(path, { method, body, headers: { cookie: cookieHeader, origin: ADMIN, ...headers } });
}

// Revision-aware product writes (updateProduct/DELETE require expectedRevision).
async function productGet(id) {
  const res = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(id)}`);
  assert.ok(res.ok, `product GET ${id} failed: ${res.status}`);
  return res.body.data ?? res.body;
}

async function productUpdate(id, patch) {
  const current = await productGet(id);
  return adminAuthed(`/api/v1/admin/products/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: { ...current, ...patch, id, expectedAggregateRevision: current.aggregateRevision },
  });
}

async function productDelete(id) {
  const current = await productGet(id);
  return adminAuthed(`/api/v1/admin/products/${encodeURIComponent(id)}?expectedRevision=${current.aggregateRevision}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: {},
  });
}

async function productPolicyPatch(id, policy) {
  const current = await productGet(id);
  const res = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(id)}/sections/base`, {
    method: "PATCH",
    body: {
      section: "base",
      expectedAggregateRevision: current.aggregateRevision,
      patch: { codDepositPolicy: policy },
    },
  });
  assert.ok(res.ok, `deposit policy patch failed: ${res.status} ${JSON.stringify(res.body)}`);
}

/**
 * The monetary value in major units, with its sign.
 *
 * A locale string like "EGP 360.00" reads as 360, and a negative amount
 * keeps its minus: a negative deposit can never pass for the positive one
 * the buyer owes.
 */
function parseSignedMajorAmount(text) {
  const cleaned = String(text ?? "").replace(/\u00a0/g, " ");
  const match = cleaned.match(/\d[\d\s.,]*/);
  if (!match) return Number.NaN;
  const prefix = cleaned.slice(0, cleaned.indexOf(match[0]));
  const value = Number.parseFloat(match[0].replace(/[\s,]/g, ""));
  if (!Number.isFinite(value)) return Number.NaN;
  return /[-−]/.test(prefix) ? -value : value;
}

async function categoryDelete(id) {
  // A category delete needs the revision it was read at, exactly like a
  // product delete: the server refuses a stale one.
  const current = await adminAuthed(`/api/v1/admin/categories/${encodeURIComponent(id)}`);
  assert.ok(current.ok, `category GET ${id} failed: ${current.status} ${JSON.stringify(current.body)}`);
  const category = current.body.data?.category ?? current.body.category ?? current.body.data ?? current.body;
  assert.ok(Number.isInteger(category?.revision), `the category ${id} carries no revision: ${JSON.stringify(category)}`);
  return adminAuthed(`/api/v1/admin/categories/${encodeURIComponent(id)}?expectedRevision=${category.revision}`, { method: "DELETE" });
}

async function waitFor(condition, { timeoutMs = 30000, intervalMs = 500, message } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try { if (await condition()) return; } catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting: ${message ?? ""}${lastError ? ` (${lastError})` : ""}`);
}

/**
 * Read the store facts this suite depends on: the checkout config and the
 * Egyptian delivery method. Read-only.
 */
async function readEgyptianStoreFixture() {
  const checkoutConfig = await json("/api/v1/checkout/config");
  assert.ok(checkoutConfig.ok, `checkout config read failed: ${checkoutConfig.status}`);
  const config = checkoutConfig.body.data ?? checkoutConfig.body;
  const codGateway = (config.gateways ?? []).find((gateway) => gateway.id === "cod");
  const shippingMethods = await json("/api/v1/shipping-methods");
  assert.ok(shippingMethods.ok, `shipping methods read failed: ${shippingMethods.status}`);
  const methods = (shippingMethods.body.data ?? shippingMethods.body).shippingMethods ?? [];
  const egMethods = methods.filter((method) => (method.countries ?? []).some((country) => country.code === "EG"));
  // Pick the intended fixture method by name, never by position and never by
  // how many EG methods there are: a store with several EG methods must still
  // exercise this one, and a lone method with another name must not pass.
  const egMethod = egMethods.find((method) => method.name === SHIPPING_METHOD_NAME);
  return { config, codGateway, egMethods, egMethod, methods };
}

/**
 * The store must already be the Egyptian one before any scenario runs:
 * otherwise the amounts below would fit any store. The suite never creates
 * these prerequisites, so it checks them up front and names every missing
 * piece instead of failing later on a half-mutated store.
 */
async function assertEgyptianStorePrerequisites() {
  const { config, codGateway, egMethods, egMethod } = await readEgyptianStoreFixture();
  const missing = [];
  if (config.currency?.code !== "EGP") {
    missing.push(`store currency EGP (got ${config.currency?.code ?? "none"})`);
  }
  if (config.market?.handle !== "egypt") {
    missing.push(`Egypt market (got ${config.market?.handle ?? "none"})`);
  }
  if (!codGateway) {
    missing.push("a cash on delivery gateway");
  } else {
    if (!(codGateway.countries ?? []).includes("EG")) missing.push("cash on delivery serving EG");
    if (!(codGateway.currencies ?? []).includes("EGP")) missing.push("cash on delivery charging EGP");
  }
  if (egMethods.length === 0) {
    missing.push("a delivery method serving EG");
  } else if (!egMethod) {
    missing.push(`a delivery method named ${SHIPPING_METHOD_NAME}`);
  } else if (egMethod.fee !== SHIPPING_MAJOR) {
    missing.push(`the ${SHIPPING_METHOD_NAME} EG delivery fee ${SHIPPING_MAJOR} (got ${egMethod.fee})`);
  }
  assert.deepEqual(missing, [], [
    "the store is missing the prerequisites this acceptance suite needs:",
    ...missing.map((entry) => `- ${entry}`),
    "Provision the Egyptian store first (EGP currency, Egypt market, cash on delivery for EG/EGP,",
    `a ${SHIPPING_METHOD_NAME} delivery method for EG with a ${SHIPPING_MAJOR} fee); the suite never creates them.`,
  ].join("\n"));
}

void describe("manual COD deposit — genuine browser acceptance (live stack)", async () => {
  let createdProductId = null;
  let createdProductSlug = null;
  let createdVariantId = null;
  let createdCategoryId = null;
  let secondCategoryId = null;
  let originalCheckoutFlow = null;

  before(async () => {
    // The prerequisites first: a store that cannot run the suite must fail
    // before it creates a product, not after.
    await assertEgyptianStorePrerequisites();
    const chromeBinary = process.env.CHROME_BIN
      ?? (existsSync("/opt/google/chrome/chrome") ? "/opt/google/chrome/chrome" : undefined);
    browser = await chromium.launch(chromeBinary ? { executablePath: chromeBinary } : {});
    adminCookies = await signInAdmin();
    adminContext = await browser.newContext();
    await adminContext.addCookies(adminCookies);
  });

  after(async () => {
    // Suite-level cleanup (correction #3): restore policy and trash the
    // fixture even on failure. A cleanup the server refuses leaves the store
    // changed, so every refusal is collected here and fails the suite once
    // the remaining cleanup steps have run.
    const cleanupFailures = [];
    if (createdProductId) {
      // The policy reset and the deletion are separate steps: a refused reset
      // must not keep the fixture product alive.
      try {
        const restored = await productUpdate(createdProductId, { codDepositPolicy: "inherit" });
        if (!restored.ok) cleanupFailures.push(new Error(`deposit policy restore failed: ${restored.status} ${JSON.stringify(restored.body)}`));
      } catch (error) {
        cleanupFailures.push(error);
      }
      try {
        const deleted = await productDelete(createdProductId);
        if (!deleted.ok) cleanupFailures.push(new Error(`product cleanup failed: ${deleted.status} ${JSON.stringify(deleted.body)}`));
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (createdCategoryId) {
      try {
        const deleted = await categoryDelete(createdCategoryId);
        if (!deleted.ok) cleanupFailures.push(new Error(`category cleanup failed: ${deleted.status} ${JSON.stringify(deleted.body)}`));
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (secondCategoryId) {
      try {
        const deleted = await categoryDelete(secondCategoryId);
        if (!deleted.ok) cleanupFailures.push(new Error(`second category cleanup failed: ${deleted.status} ${JSON.stringify(deleted.body)}`));
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    // The suite switched the manual deposit on: the store goes back to the
    // settings it had before the run. A restore the server refuses leaves the
    // store changed, so it fails the suite instead of passing quietly.
    if (originalCheckoutFlow) {
      try {
        const current = await adminAuthed("/api/v1/admin/settings/checkout-flow");
        assert.ok(current.ok, `checkout-flow settings read failed: ${current.status} ${JSON.stringify(current.body)}`);
        const { revision, ..._currentBody } = current.body.data;
        const { revision: _originalRevision, ...originalBody } = originalCheckoutFlow;
        const restored = await adminAuthed("/api/v1/admin/settings/checkout-flow", { method: "PUT", body: { ...originalBody, expectedRevision: revision } });
        assert.ok(restored.ok, `checkout-flow settings restore failed: ${restored.status} ${JSON.stringify(restored.body)}`);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      if (adminContext) await adminContext.close();
    } catch (error) {
      cleanupFailures.push(error);
    } finally {
      // The browser closes even when the context cleanup fails.
      await browser?.close();
    }
    if (cleanupFailures.length > 0) {
      throw new Error([
        `the suite left the store changed: ${cleanupFailures.length} cleanup step(s) failed`,
        ...cleanupFailures.map((failure) => `- ${failure.message}`),
      ].join("\n"), { cause: cleanupFailures[0] });
    }
  });

  // ── B1: Admin product creation with deposit policy ──
  void it("B1: creates a product with deposit policy through the admin UI", async () => {
    // Configure COD deposit so the store has a known policy (correction #2).
    const currentSettings = await adminAuthed("/api/v1/admin/settings/checkout-flow");
    assert.ok(currentSettings.ok, `checkout-flow settings read failed: ${currentSettings.status}`);
    const { revision: _rev, ...settingsBody } = currentSettings.body.data;
    originalCheckoutFlow = currentSettings.body.data;
    const settings = await adminAuthed("/api/v1/admin/settings/checkout-flow", { method: "PUT", body: {
      ...settingsBody,
      codDepositEnabled: true,       codDepositMode: "fixed",
      codDepositAmount: DEPOSIT_FIXED_MAJOR,
      codDepositPercent: 0,
      expectedRevision: currentSettings.body.data.revision,
    } });
    assert.ok(settings.ok, `checkout-flow settings update failed: ${settings.status} ${JSON.stringify(settings.body)}`);

    // Configure Cairo as a delivery location so checkout city validation passes.
    const deliveryImport = await adminAuthed("/api/v1/admin/settings/delivery-locations/import", { method: "POST", body: {
      country: "EG",
      source: "test",
      version: "1",
      places: [
        { key: "egypt", level: 1, parent: null, name: "Egypt", active: true },
        { key: "cairo_gov", level: 2, parent: "egypt", name: "Cairo", active: true },
        { key: "cairo_city", level: 3, parent: "cairo_gov", name: "Cairo", active: true },
      ],
    } });
    // A refused import leaves Cairo missing, and a later checkout then fails
    // for a reason that has nothing to do with the deposit.
    assert.ok(deliveryImport.ok, `delivery-location import failed: ${deliveryImport.status} ${JSON.stringify(deliveryImport.body)}`);

    // Create the category via API before navigating, so the combobox is populated on load.
    const catTs = Date.now();
    const categoryName = `Browser Acceptance Category ${catTs}`;
    const categorySlug = `browser-acceptance-category-${catTs}`;
    const category = await adminAuthed("/api/v1/admin/categories", { method: "POST", body: { name: categoryName, slug: categorySlug } });
    assert.ok(category.ok, `category creation failed: ${category.status} ${JSON.stringify(category.body)}`);
    createdCategoryId = category.body.data?.category?.id ?? category.body?.category?.id ?? null;

    const context = await browser.newContext();
    await context.addCookies(adminCookies);
    const page = await context.newPage();
    try {
      const res = await page.goto(`${ADMIN}/admin/products/new`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `product create page should load, got ${res.status()}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);

      // Deposit policy card lazy-loads after page load; wait for it before filling fields.
      const requiredRadio = page.locator('[role="radio"][value="required"]');
      await requiredRadio.waitFor({ state: "visible", timeout: 120000 });

      // Title field (required).
      const nameInput = page.locator('input[name="name"]');
      await nameInput.waitFor({ state: "visible", timeout: 30000 });
      await nameInput.fill(PRODUCT_NAME);

      // Slug field.
      const slugInput = page.locator('input[name="slug"]');
      if (await slugInput.count() > 0) {
        await slugInput.fill(PRODUCT_SLUG);
      }

      // Category: select the newly created category in the UI combobox.
      const categoryCombobox = page.getByRole("combobox", { name: "Category" });
      if (await categoryCombobox.count() > 0) {
        await categoryCombobox.click();
        await page.waitForTimeout(500);
        await page.getByRole("option", { name: categoryName }).click();
      }

      // Price field (PricingCard name="price").
      const priceInput = page.locator('input[name="price"]');
      await priceInput.waitFor({ state: "visible", timeout: 30000 });
      await priceInput.fill(String(PRODUCT_PRICE_MAJOR));

      // Status: Active.
      const activeRadio = page.getByRole("radio", { name: /Active/ });
      if (await activeRadio.count() > 0) {
        await activeRadio.first().click();
      }

      // Deposit policy: Required.
      await requiredRadio.click();

      // Save: wait for the save response before reloading (correction #6).
      let saveResponse = null;
      page.on("response", (response) => {
        if (response.url().includes("/api/v1/admin/products") && response.request().method() === "POST") {
          saveResponse = response;
        }
      });
      const saveButton = page.locator("[data-save-bar] button").filter({ hasText: /^Save$/ });
      await saveButton.waitFor({ state: "visible", timeout: 30000 });
      await waitFor(() => saveButton.isEnabled().then((e) => e === true), { message: "Save button becomes enabled", timeoutMs: 30000 });
      await saveButton.click();

      // Wait for the creation response to succeed.
      await waitFor(() => saveResponse !== null, { message: "product creation response received", timeoutMs: 60000 });
      assert.ok(saveResponse.ok(), `product creation failed: ${saveResponse.status()}`);

      // Read back the real product + variant IDs (correction #2: never guess).
      // The id comes from the creation response: a product of the same name
      // that already existed must never be mistaken for the new one.
      const savePayload = await saveResponse.json().catch(() => null);
      const savedProduct = savePayload?.data ?? savePayload;
      assert.ok(savedProduct?.id, `product creation response carried no product id: ${JSON.stringify(savePayload)}`);
      createdProductId = savedProduct.id;
      // The creation response carries no slug, so read the stored product back
      // for the slug the storefront route needs.
      const createdProduct = await productGet(createdProductId);
      createdProductSlug = createdProduct?.slug ?? savedProduct.slug ?? null;
      assert.ok(createdProductSlug, "the created product must carry a slug for the storefront route");

      // Variants may be created asynchronously after the UI save; poll until present.
      let variantId = null;
      await waitFor(async () => {
        const variants = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(createdProductId)}/variants`);
        const variantList = variants.body.data?.variants ?? variants.body.variants ?? [];
        if (variantList.length > 0) { variantId = variantList[0].id; return true; }
        return false;
      }, { message: "product variant becomes available", timeoutMs: 60000 });
      createdVariantId = variantId;
      assert.ok(createdVariantId, "product has no variants");

      // Set inventory so the product is purchasable in the storefront.
      const stockResult = await adminAuthed("/api/v1/admin/inventory/stock-set", {
        method: "POST",
        body: { variantId: createdVariantId, newStock: 100, reason: "Browser acceptance test" },
        headers: { "idempotency-key": Date.now().toString() },
      });
      assert.ok(stockResult.ok, `stock set failed: ${stockResult.status} ${JSON.stringify(stockResult.body)}`);

      // Verify the deposit policy persisted via API.
      const check = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(createdProductId)}`);
      assert.strictEqual(check.ok, true, `product GET failed: ${check.status}`);
      const prod = check.body.data ?? check.body;
      assert.strictEqual(prod.codDepositPolicy, "required", `expected codDepositPolicy=required, got ${prod.codDepositPolicy}`);
    } finally {
      await context.close();
    }
  });

  // ── B2: Policy-only edit, save, reload and persistence ──
  void it("B2: edits only the deposit policy, saves, reloads and verifies persistence", async () => {
    assert.ok(createdProductId, "B1 must create a product first");

    const context = await browser.newContext();
    await context.addCookies(adminCookies);
    const page = await context.newPage();
    try {
      const res = await page.goto(`${ADMIN}/admin/products/${encodeURIComponent(createdProductId)}/edit`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `product edit page should load, got ${res.status()}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);

      // Confirm current policy is "Require deposit".
      await page.locator('[role="radio"][value="required"]').waitFor({ state: "visible", timeout: 120000 });
      assert.strictEqual(await page.locator('[role="radio"][value="required"]').first().isChecked(), true, "Require deposit should be checked before edit");

      // Edit ONLY the deposit policy: switch to "Exempt".
      await page.locator('[role="radio"][value="exempt"]').first().click();

      // Save: wait for the save response before reloading (correction #6).
      let saveResponse = null;
      page.on("response", (response) => {
        if (response.url().includes(`/api/v1/admin/products/${encodeURIComponent(createdProductId)}`) && response.request().method() === "PUT") {
          saveResponse = response;
        }
      });
      const saveButton = page.locator("[data-save-bar] button").filter({ hasText: /^Save$/ });
      await saveButton.waitFor({ state: "visible", timeout: 30000 });
      await waitFor(() => saveButton.isEnabled().then((e) => e === true), { message: "Save button becomes enabled", timeoutMs: 30000 });
      await saveButton.click();
      await waitFor(() => saveResponse !== null, { message: "product update response received", timeoutMs: 60000 });
      assert.ok(saveResponse.ok(), `product update failed: ${saveResponse.status()}`);

      // Reload and verify Exempt persisted in UI.
      await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await waitFor(() => page.locator('[role="radio"][value="exempt"]').first().isChecked().then((c) => c === true), { message: "Exempt radio checked after reload", timeoutMs: 30000 });

      // Verify persistence via API (source of truth).
      const updated = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(createdProductId)}`);
      assert.strictEqual(updated.ok, true, `product GET failed: ${updated.status}`);
      const prod = updated.body.data ?? updated.body;
      assert.strictEqual(prod.codDepositPolicy, "exempt", `expected codDepositPolicy=exempt, got ${prod.codDepositPolicy}`);

      // Restore to "Require deposit" for dependent scenarios.
      await page.locator('[role="radio"][value="required"]').first().click();
      await waitFor(() => saveButton.isEnabled().then((e) => e === true), { message: "Save button enabled for restore", timeoutMs: 30000 });
      // The radio is checked by the click itself, so the restore is proven by
      // the save response and the stored policy, not by the radio state.
      saveResponse = null;
      await saveButton.click();
      await waitFor(() => saveResponse !== null, { message: "product restore response received", timeoutMs: 60000 });
      assert.ok(saveResponse.ok(), `product restore failed: ${saveResponse.status()}`);
      const restored = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(createdProductId)}`);
      assert.strictEqual(restored.ok, true, `product GET failed: ${restored.status}`);
      const restoredProd = restored.body.data ?? restored.body;
      assert.strictEqual(restoredProd.codDepositPolicy, "required", `expected codDepositPolicy=required after restore, got ${restoredProd.codDepositPolicy}`);
    } finally {
      await context.close();
    }
  });

  // ── B3: Product policy filtering through the UI ──
  void it("B3: filters products by deposit policy through the UI", async () => {
    assert.ok(createdProductId, "B1 must create a product first");

    const context = await browser.newContext();
    await context.addCookies(adminCookies);
    const page = await context.newPage();
    try {
      const res = await page.goto(`${ADMIN}/admin/products`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `products list should load, got ${res.status()}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);

      // Open the Filters panel first — filters live in a collapsible panel closed by default (correction #7).
      const filtersButton = page.getByRole("button", { name: /^Filters/ });
      await filtersButton.waitFor({ state: "visible", timeout: 30000 });
      await filtersButton.click();

      // Drive the actual codDepositPolicy filter control now that the panel is open.
      const filterTrigger = page.getByLabel("Product deposit policy");
      await filterTrigger.waitFor({ state: "visible", timeout: 60000 });
      await filterTrigger.click();
      await page.getByRole("option", { name: "Always require deposit" }).click();

      // Confirm the filter was applied (URL updates with codDepositPolicy=required).
      await page.waitForURL((url) => url.searchParams.get("codDepositPolicy") === "required", { timeout: 30000 });

      // Wait for the filtered product to appear in the table (its edit link).
      await page.locator(`a[href="/admin/products/${encodeURIComponent(createdProductId)}/edit"]`).waitFor({ state: "visible", timeout: 30000 });

      // Verify against the API that every shown product is required-policy.
      const filtered = await adminAuthed("/api/v1/admin/products?codDepositPolicy=required&limit=100");
      assert.strictEqual(filtered.ok, true, `filtered product list failed: ${filtered.status}`);
      const filteredProducts = filtered.body.data?.products ?? filtered.body.products ?? [];
      assert.ok(filteredProducts.length > 0, "filter should return at least one required-policy product");
      for (const p of filteredProducts) {
        assert.strictEqual(p.codDepositPolicy, "required", `every filtered product should be required, got ${p.id}:${p.codDepositPolicy}`);
      }

      // The rendered rows must be exactly the required-policy products: read
      // the rows the UI actually shows and tie each one to the API list.
      const rowLinks = page.locator('a[href^="/admin/products/"][href$="/edit"]');
      await waitFor(async () => (await rowLinks.count()) > 0, { message: "filtered rows render", timeoutMs: 30000 });
      const renderedIds = (await rowLinks.evaluateAll((nodes) => nodes.map((node) => {
        const match = /\/admin\/products\/([^/]+)\/edit/.exec(node.getAttribute("href") ?? "");
        return match ? decodeURIComponent(match[1]) : null;
      }))).filter((id) => typeof id === "string");
      assert.ok(renderedIds.includes(createdProductId), "the required-policy fixture should render in the filtered rows");
      const requiredIds = new Set(filteredProducts.map((p) => p.id));
      for (const id of renderedIds) {
        assert.ok(requiredIds.has(id), `rendered row ${id} should carry the required policy`);
      }

      // A product with another policy must leave the rows under this filter.
      await productPolicyPatch(createdProductId, "exempt");
      try {
        // The rows of a list that has not loaded yet are empty, so an absent
        // row proves nothing on its own. The check waits for the request the
        // Required filter makes and for its answer: the server list must no
        // longer carry the fixture, and then the rows must not show it.
        const filteredResponses = [];
        const captureFiltered = (response) => {
          const url = new URL(response.url());
          if (url.pathname.endsWith("/api/v1/admin/products") && url.searchParams.get("codDepositPolicy") === "required") {
            filteredResponses.push(response);
          }
        };
        page.on("response", captureFiltered);
        try {
          await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
          await page.waitForLoadState("networkidle").catch(() => undefined);
          await waitFor(() => filteredResponses.length > 0, { message: "the required-policy products request completes", timeoutMs: 30000 });
          const filteredResponse = filteredResponses[filteredResponses.length - 1];
          assert.ok(filteredResponse.ok(), `the required-policy products request failed: ${filteredResponse.status()}`);
          const filteredBody = await filteredResponse.json().catch(() => null);
          assert.ok(filteredBody, `the required-policy products response was not readable: ${filteredResponse.status()}`);
          const filteredRows = filteredBody?.data?.products ?? filteredBody?.products;
          assert.ok(Array.isArray(filteredRows), `the required-policy products response carried no product list: ${JSON.stringify(filteredBody)}`);
          assert.ok(
            !filteredRows.some((row) => row.id === createdProductId),
            `the exempt product must leave the required-policy list, got ${JSON.stringify(filteredRows.map((row) => row.id))}`,
          );
          // The list must finish rendering before its rows are read: a table
          // that has not rendered yet has no rows at all, so an absent row
          // would prove nothing on its own.
          await waitFor(async () => {
            const results = page.locator("[data-data-table-results]");
            if ((await results.count()) === 0) return false;
            return (await results.first().getAttribute("aria-busy")) === null;
          }, { message: "the filtered list finishes loading", timeoutMs: 30000 });
          const renderedAfter = (await page.locator('a[href^="/admin/products/"][href$="/edit"]').evaluateAll((nodes) => nodes.map((node) => {
            const match = /\/admin\/products\/([^/]+)\/edit/.exec(node.getAttribute("href") ?? "");
            return match ? decodeURIComponent(match[1]) : null;
          }))).filter((id) => typeof id === "string");
          assert.deepEqual(
            [...renderedAfter].sort(),
            filteredRows.map((row) => row.id).sort(),
            "the rendered rows must be exactly the rows the server answered",
          );
        } finally {
          page.off("response", captureFiltered);
        }
      } finally {
        await productPolicyPatch(createdProductId, "required");
      }

      // The fixture comes back under the same filter once its policy returns.
      await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await page.locator(`a[href="/admin/products/${encodeURIComponent(createdProductId)}/edit"]`).waitFor({ state: "visible", timeout: 30000 });
    } finally {
      await context.close();
    }
  });

  // ── B4: Bulk policy editing and persistence ──
  void it("B4: bulk-edits deposit policies and verifies persistence", async () => {
    assert.ok(createdProductId, "B1 must create a product first");

    // The second product is a fixture too: it is registered for cleanup the
    // moment it exists, so a failure between its creation and the end of the
    // test cannot leave it behind.
    let secondId = null;
    let context = null;
    let bodyFailure = null;
    let cleanupFailure = null;
    try {
      // Create a category for the second product (categoryId is required).
      const secondCategory = await adminAuthed("/api/v1/admin/categories", { method: "POST", body: { name: `Browser Acceptance Category 2 ${Date.now()}`, slug: `browser-acceptance-category-2-${Date.now()}` } });
      assert.ok(secondCategory.ok, `second category creation failed: ${secondCategory.status} ${JSON.stringify(secondCategory.body)}`);
      secondCategoryId = secondCategory.body.data?.category?.id ?? secondCategory.body?.category?.id;
      assert.ok(secondCategoryId, "second category id not found in creation response");

      // Create a second product via API so bulk edit has multiple targets. All required fields supplied.
      const secondSlug = `browser-acceptance-cod-product-2-${Date.now()}`;
      const second = await adminAuthed("/api/v1/admin/products", { method: "POST", body: { name: "Browser Acceptance COD Product 2", slug: secondSlug, description: "Browser acceptance bulk edit product 2", price: PRODUCT_PRICE_MAJOR, categoryId: secondCategoryId, isActive: true, productCondition: "new", metaTitle: null, metaDescription: null, media: [], attributes: [], additionalInfo: [] } });
      assert.ok(second.ok, `second product creation failed: ${second.status} ${JSON.stringify(second.body)}`);
      secondId = second.body.data?.id ?? second.body.id;
      assert.ok(secondId, "second product id not found in creation response");
      const secondVariant = await adminAuthed(`/api/v1/admin/products/${encodeURIComponent(secondId)}/variants`);
      assert.ok(secondVariant.ok, `second variants list failed: ${secondVariant.status}`);

      context = await browser.newContext();
      await context.addCookies(adminCookies);
      const page = await context.newPage();
      // Products travel as ids in the URL query param (no checkboxes on the bulk editor).
      const res = await page.goto(`${ADMIN}/admin/products/bulk-edit?ids=${encodeURIComponent(createdProductId)},${encodeURIComponent(secondId)}`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `bulk-edit page should load, got ${res.status()}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);

      // Wait for both product rows to render in the bulk editor grid.
      await page.locator(`a[href="/admin/products/${encodeURIComponent(createdProductId)}/edit"]`).waitFor({ state: "visible", timeout: 30000 });
      await page.locator(`a[href="/admin/products/${encodeURIComponent(secondId)}/edit"]`).waitFor({ state: "visible", timeout: 30000 });

      // The first row changes its deposit policy to "Exempt"; the second row is
      // set back to the value it already has, so the editor must patch only the
      // row whose policy actually changed.
      const rowPolicies = [[PRODUCT_NAME, "Exempt"], ["Browser Acceptance COD Product 2", "Inherit"]];
      for (const [name, option] of rowPolicies) {
        const comboboxes = page.locator('[role="combobox"]');
        await comboboxes.first().waitFor({ state: "visible", timeout: 30000 });
        const count = await comboboxes.count();
        let found = false;
        for (let i = 0; i < count; i++) {
          const label = await comboboxes.nth(i).getAttribute("aria-label") ?? "";
          if (label === `COD deposit policy of ${name}`) {
            await comboboxes.nth(i).click();
            await page.getByRole("option", { name: option, exact: true }).click();
            found = true;
            break;
          }
        }
        if (!found) throw new Error(`No deposit-policy combobox found for product "${name}"`);
      }

      // Save via the SaveBar. The writes the page makes are recorded: a write
      // that touches the row the editor was not supposed to change shows up
      // here, even when the stored value stays the same.
      const writes = [];
      const writeAnswers = [];
      const captureWrite = (request) => {
        if (request.method() === "GET" || request.method() === "HEAD") return;
        writes.push({ method: request.method(), url: request.url(), body: request.postData() ?? "" });
      };
      const captureWriteAnswer = (response) => {
        const request = response.request();
        if (request.method() === "GET" || request.method() === "HEAD") return;
        writeAnswers.push({ method: request.method(), url: response.url(), status: response.status() });
      };
      page.on("request", captureWrite);
      page.on("response", captureWriteAnswer);
      try {
        const bulkSave = page.locator("[data-save-bar] button").filter({ hasText: /^Save$/ });
        await bulkSave.waitFor({ state: "visible", timeout: 30000 });
        await bulkSave.click();

        // The save is done when the bar reports it: the button carries
        // aria-busy while the save runs, and the bar hides itself once the
        // draft is clean. The listener stays attached until the bar is done,
        // so a write that lands late is still seen.
        await waitFor(() => writes.length > 0, { message: "the bulk save writes the changed row", timeoutMs: 30000 });
        await waitFor(
          () => writeAnswers.some((answer) => answer.url.includes(createdProductId)),
          { message: "the bulk save answers the changed row", timeoutMs: 60000 },
        );
        await waitFor(async () => {
          if ((await bulkSave.count()) === 0) return true;
          return (await bulkSave.first().getAttribute("aria-busy")) === null;
        }, { message: "the bulk save reports it finished", timeoutMs: 60000 });

        // The changed row was written.
        assert.ok(
          writes.some((write) => write.url.includes(createdProductId)),
          `the bulk editor must write the changed row ${createdProductId}, got ${JSON.stringify(writes)}`,
        );
        // The unchanged row was not: the editor must not write a row whose
        // policy already held the chosen value.
        const untouchedWrites = writes.filter((write) => write.url.includes(secondId) || write.body.includes(secondId));
        assert.deepEqual(untouchedWrites, [], `the bulk editor must not write the unchanged row ${secondId}`);
      } finally {
        page.off("request", captureWrite);
        page.off("response", captureWriteAnswer);
      }

      // Verify persistence via API: the changed row is saved, the untouched row
      // keeps its own policy.
      await waitFor(async () => {
        const check = await adminAuthed("/api/v1/admin/products?limit=100");
        const rows = check.body.data?.products ?? check.body.products ?? [];
        const found = rows.filter((p) => [createdProductId, secondId].includes(p.id));
        const changed = found.find((p) => p.id === createdProductId);
        const untouched = found.find((p) => p.id === secondId);
        return found.length === 2 && changed?.codDepositPolicy === "exempt"
          && untouched?.codDepositPolicy === "inherit";
      }, { message: "bulk-edited policies persist via API", timeoutMs: 60000 });

      // Restore the first product before the storefront tests read it: the
      // response is checked, so a refusal cannot leave it exempt.
      await productPolicyPatch(createdProductId, "required");
      createdVariantId = secondVariant.body.data?.variants?.[0]?.id ?? secondVariant.body.variants?.[0]?.id ?? createdVariantId;
    } catch (error) {
      bodyFailure = error;
    } finally {
      try {
        if (context) await context.close();
      } catch (error) {
        cleanupFailure = error;
      }
      // The second product is a fixture: it never outlives the test, even
      // when closing the browser context fails.
      if (secondId) {
        try {
          const deleted = await productDelete(secondId);
          if (!deleted.ok) cleanupFailure ??= new Error(`second product cleanup failed: ${deleted.status} ${JSON.stringify(deleted.body)}`);
        } catch (error) {
          cleanupFailure ??= error;
        }
      }
    }
    if (bodyFailure) throw bodyFailure;
    if (cleanupFailure) throw cleanupFailure;
  });

  // ── B5: Add product through storefront UI, verify the exact cart total ──
  void it("B5: adds product through storefront UI and verifies the exact cart total", async () => {
    assert.ok(createdProductId, "B1 must create a product first");

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      // Navigate to the product page and read actual product data.
      const res = await page.goto(`${STOREFRONT}/products/${encodeURIComponent(createdProductSlug)}`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `product page should load, got ${res.status()}`);
      await page.waitForTimeout(1000);

      // Drive the actual Add to cart UI (correction #3).
      const addButton = page.locator('[data-action="add-to-cart"]');
      await addButton.waitFor({ state: "visible", timeout: 30000 });
      await addButton.click();

      // Wait briefly for the add-to-cart action to be processed.
      await page.waitForTimeout(2000);

      const cartRes = await page.goto(`${STOREFRONT}/cart`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.strictEqual(cartRes.status(), 200, "cart page should load");

      // Wait for cart hydration with items.
      await waitFor(() => page.locator("#cartPageRoot").getAttribute("data-cart-state").then((s) => s === "items"), { message: "cart hydrates with items", timeoutMs: 120000 });

      // Wait for shipping/cost calculation to complete.
      await waitFor(async () => {
        const totalText = await page.locator("#total").innerText();
        return totalText !== "Calculating…" && totalText !== "—";
      }, { message: "cart total calculated", timeoutMs: 30000 });

      // Exact monetary assertions in minor units (correction #4): never accept 360 and 3600 as equivalent.
      const totalText = await page.locator("#total").innerText();
      const totalMajor = parseSignedMajorAmount(totalText);
      assert.strictEqual(totalMajor, PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR, `expected cart total ${PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR}, got ${totalText}`);

      // Verify the COD deposit is required for this product.
      const bodyText = await page.locator("body").innerText();
      assert.ok(bodyText.includes(PRODUCT_NAME), `product "${PRODUCT_NAME}" should be in cart`);

      // The cart's own live quote carries the manual COD deposit, so the
      // deposit applies to this cart before any order is placed.
      const manualDeposit = await waitFor(
        () => page.evaluate(() => document.getElementById("expectedQuoteFingerprint")?.dataset.manualCodDeposit ?? "")
          .then((value) => value === "true"),
        { message: "cart quote marks the manual COD deposit", timeoutMs: 30000 },
      ).then(() => true).catch(() => false);
      assert.ok(manualDeposit, "the cart quote should mark the manual COD deposit");
    } finally {
      await context.close();
    }
  });

  // ── B6: Place order through browser and verify exact persisted payment plan ──
  void it("B6: places order through browser and verifies exact persisted payment plan", async () => {
    assert.ok(createdProductId, "B1 must create a product first");

    const context = await browser.newContext();
    const page = await context.newPage();
    let orderId = null;
    let bodyFailure = null;
    let cleanupFailure = null;
    // The placement response is the committed order: the redirect is checked
    // against the id it carries, so a redirect to another order cannot pass
    // for this one. The body is read through the route handler because the
    // page navigates to the receipt as soon as the order is placed, and the
    // browser then drops the body of the finished request. The request still
    // goes to the real server and the real answer is passed through unchanged.
    let placement = null;
    await context.route("**/api/checkout/create-order", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      placement = { status: response.status(), body };
      await route.fulfill({ response, body });
    });
    try {
      // The store under test must be the Egyptian one, otherwise the amounts
      // below would fit any store: the EGP currency, the Egypt market, cash
      // on delivery that serves EG and charges EGP, and a delivery method
      // that serves EG for 60 EGP. The same facts the preflight checked.
      const { config, codGateway, egMethod, methods } = await readEgyptianStoreFixture();
      assert.strictEqual(config.currency?.code, "EGP", `expected the EGP store currency, got ${JSON.stringify(config.currency)}`);
      assert.strictEqual(config.market?.handle, "egypt", `expected the Egypt market, got ${JSON.stringify(config.market)}`);
      assert.ok(codGateway, "cash on delivery is not offered");
      assert.ok((codGateway.countries ?? []).includes("EG"), `cash on delivery must serve EG, got ${JSON.stringify(codGateway.countries)}`);
      assert.ok((codGateway.currencies ?? []).includes("EGP"), `cash on delivery must charge EGP, got ${JSON.stringify(codGateway.currencies)}`);
      assert.ok(egMethod, `the ${SHIPPING_METHOD_NAME} delivery method must serve EG, got ${JSON.stringify(methods.map((method) => method.name))}`);
      assert.ok((egMethod.countries ?? []).some((country) => country.code === "EG"), `the chosen delivery method must serve EG, got ${JSON.stringify(egMethod.countries)}`);
      assert.strictEqual(egMethod.fee, SHIPPING_MAJOR, `expected the EG delivery fee ${SHIPPING_MAJOR}, got ${egMethod.fee}`);

      const res = await page.goto(`${STOREFRONT}/products/${encodeURIComponent(createdProductSlug)}`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.ok([200].includes(res.status()), `product page should load, got ${res.status()}`);
      await page.waitForTimeout(1000);

      // Drive the actual Add to cart UI.
      // The product page writes the line into the browser cart, so wait for
      // that write: navigating before it lands could cancel the line.
      const addButton = page.locator('[data-action="add-to-cart"]');
      await addButton.waitFor({ state: "visible", timeout: 30000 });
      await addButton.click();
      await waitFor(
        () => page.evaluate((productId) => {
          const raw = window.localStorage.getItem("cart:v3");
          if (!raw) return false;
          try {
            const cart = JSON.parse(raw);
            return Object.values(cart?.items ?? {}).some((item) => item?.id === productId);
          } catch {
            return false;
          }
        }, createdProductId),
        { message: "the cart line is persisted", timeoutMs: 30000 },
      );

      const cartRes = await page.goto(`${STOREFRONT}/cart`, { waitUntil: "domcontentloaded", timeout: 120000 });
      assert.strictEqual(cartRes.status(), 200, "cart page should load");
      await waitFor(() => page.locator("#cartPageRoot").getAttribute("data-cart-state").then((s) => s === "items"), { message: "cart hydrates with items", timeoutMs: 120000 });

      // Wait for shipping/cost calculation to complete.
      await waitFor(async () => {
        const totalText = await page.locator("#total").innerText();
        return totalText !== "Calculating…" && totalText !== "—";
      }, { message: "cart total calculated", timeoutMs: 30000 });

      // Verify exact deposit/balance before placing.
      const totalText = await page.locator("#total").innerText();
      const totalMajor = parseSignedMajorAmount(totalText);
      assert.strictEqual(totalMajor, PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR, `expected cart total ${PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR}, got ${totalText}`);

      // Fill mandatory checkout fields — assert each exists before filling (correction #8).
      const nameInput = page.locator("#customerName");
      assert.ok(await nameInput.count() > 0, "customerName field not found");
      await nameInput.fill("Browser Acceptance Buyer");

      const emailInput = page.locator("#customerEmail");
      assert.ok(await emailInput.count() > 0, "customerEmail field not found");
      await emailInput.fill("buyer@example.test");

      // A number outside Bangladesh is decided by the full phone validator, so
      // wait for the canonical E.164 value the field writes for it.
      const phoneInput = page.locator("#customerPhone-input");
      assert.ok(await phoneInput.count() > 0, "customerPhone field not found");
      await phoneInput.fill("1000000000");
      await waitFor(
        () => page.evaluate(() => document.querySelector('#customerPhone-field input[name="customerPhone"]')?.value ?? "").then((value) => value.startsWith("+")),
        { message: "phone number validated into E.164", timeoutMs: 30000 },
      );

      // Egypt is not the delivery-hierarchy country: the address follows
      // Egypt's own rules, where the city is the locality.
      const addressInput = page.locator("#shippingAddress");
      if (await addressInput.count() > 0) await addressInput.fill("123 Test Street, Cairo");
      const localityInput = page.locator("#shippingLocality, [name='shippingLocality']");
      if (await localityInput.count() > 0) await localityInput.fill("Cairo");
      const adminAreaInput = page.locator("#shippingAdminArea, [name='shippingAdminArea']");
      if (await adminAreaInput.count() > 0) await adminAreaInput.fill("Cairo");
      const postalCodeInput = page.locator("#shippingPostalCode, [name='shippingPostalCode']");
      if (await postalCodeInput.count() > 0) await postalCodeInput.fill("11511");

      // Choose the intended delivery method in the cart: the options follow
      // the address, so they appear once the address fields are filled.
      const rateOption = page.locator(`[data-rate-id="${egMethod.id}"]`);
      await rateOption.waitFor({ state: "visible", timeout: 30000 });
      const rateInput = rateOption.locator('input[type="radio"]');
      if (!(await rateInput.isChecked().catch(() => false))) {
        await rateInput.check({ force: true });
      }
      await page.evaluate(() => window.cartTotalsSettled?.()).catch(() => {});
      await waitFor(async () => {
        const text = await page.locator("#total").innerText();
        return parseSignedMajorAmount(text) === PRODUCT_PRICE_MAJOR + SHIPPING_MAJOR;
      }, { message: "cart total keeps the chosen delivery fee", timeoutMs: 30000 });

      // The cart's own button: the storefront moves the buyer to the payment
      // step, where cash on delivery carries the manual COD deposit. The cart
      // re-quotes after the address changes, so wait for the totals and press
      // again while the page is still busy.
      const cartSubmit = page.locator("#submitButton");
      await cartSubmit.waitFor({ state: "visible", timeout: 30000 });
      let reachedPayment = false;
      for (let attempt = 1; attempt <= 3 && !reachedPayment; attempt++) {
        await page.evaluate(() => window.cartTotalsSettled?.()).catch(() => {});
        await cartSubmit.click();
        reachedPayment = await page.waitForURL(/\/checkout(\?|$)/, { timeout: 15000 }).then(() => true).catch(() => false);
      }
      assert.ok(reachedPayment, `cart checkout button did not reach the payment step (${page.url()})`);

      // The payment step: cash on delivery is the store's only method, and it
      // carries the deposit the buyer pays before the order is prepared.
      const codMethod = page.locator('#paymentMethods [data-method="cod"]');
      await codMethod.waitFor({ state: "visible", timeout: 60000 });
      const codButton = codMethod.locator("button");
      if (await codButton.count() > 0) await codButton.click();

      // The payment step shows the exact deposit and the cash balance, each in
      // its own labelled row: a buyer has to read which amount is paid before
      // the order is prepared and which is paid on delivery. The rows are
      // picked by their label, so a swapped deposit and balance cannot pass.
      const DEPOSIT_ROW_LABEL = "Deposit required before we prepare your order";
      const BALANCE_ROW_LABEL = "Due on delivery";
      let depositRow = null;
      let balanceRow = null;
      await waitFor(async () => {
        const rows = await page.evaluate(() => {
          // A row the buyer cannot see must not satisfy the check: the
          // amounts have to be on the page, not only in the DOM.
          const visible = (element) => {
            if (!element) return false;
            // An ancestor the page hides hides the element too, so the
            // ancestors are read as well: a row inside a hidden summary
            // must not satisfy the check.
            for (let node = element; node instanceof HTMLElement; node = node.parentElement) {
              const style = window.getComputedStyle(node);
              if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
            }
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          return Array.from(
            document.querySelectorAll("#summaryDetails > div"),
          ).map((row) => {
            const spans = Array.from(row.querySelectorAll("span"));
            const [label, value] = spans.map((span) => span.textContent?.trim() ?? "");
            return {
              label: label ?? "",
              value: value ?? "",
              visible: visible(row) && visible(spans[0]) && visible(spans[1]),
            };
          });
        });
        // The amount keeps its sign, so a negative deposit can never read as
        // the positive one the buyer owes. The deposit and the balance are
        // compared separately, each in its own labelled row.
        const amount = (row) => parseSignedMajorAmount(row.value);
        depositRow = rows.find((row) => row.visible && row.label === DEPOSIT_ROW_LABEL && amount(row) === DEPOSIT_FIXED_MAJOR) ?? null;
        balanceRow = rows.find((row) => row.visible && row.label === BALANCE_ROW_LABEL && amount(row) === EXPECTED_BALANCE_MINOR / 100) ?? null;
        return Boolean(depositRow && balanceRow);
      }, { message: "payment step shows the exact deposit and balance in their own labelled rows", timeoutMs: 30000 });
      assert.ok(depositRow, `payment step should show the deposit ${DEPOSIT_FIXED_MAJOR} in the ${DEPOSIT_ROW_LABEL} row`);
      assert.ok(balanceRow, `payment step should show the balance ${EXPECTED_BALANCE_MINOR / 100} in the ${BALANCE_ROW_LABEL} row`);
      assert.notStrictEqual(depositRow.label, balanceRow.label, "the deposit and the balance must be separate labelled rows");
      assert.notStrictEqual(depositRow.value, balanceRow.value, "the deposit and the balance must show different amounts");

      // The payment step places a cash order itself; when it offers the
      // place-order button to the buyer, the buyer presses it.
      const payButton = page.locator("#payButton");
      await payButton.waitFor({ state: "visible", timeout: 60000 }).catch(() => {});
      await page.waitForFunction(() => {
        const button = document.getElementById("payButton");
        return button instanceof HTMLButtonElement && !button.disabled;
      }, null, { timeout: 20000 }).catch(() => {});
      if (!page.url().includes("/order-success") && await payButton.isEnabled().catch(() => false)) {
        await payButton.click();
      }

      // The placement response comes before the redirect: read the committed
      // order id from it, then require the redirect to name that same order.
      await waitFor(() => placement !== null, { message: "the order placement response arrives", timeoutMs: 90000 });
      assert.ok(placement.status >= 200 && placement.status < 300, `order placement failed: ${placement.status} ${placement.body.slice(0, 200)}`);
      let placementPayload = null;
      try { placementPayload = placement.body ? JSON.parse(placement.body) : null; } catch { placementPayload = null; }
      assert.ok(placementPayload, `the placement response carried no body: ${placement.status} ${placement.body.slice(0, 200)}`);
      const placedOrderId = placementPayload?.data?.id ?? placementPayload?.orderId ?? placementPayload?.id ?? placementPayload?.order?.id ?? null;
      assert.ok(placedOrderId, `the placement response carried no order id: ${JSON.stringify(placementPayload)}`);
      // The cleanup cancels the order the placement response named, so the
      // id is recorded before anything else can fail.
      orderId = placedOrderId;

      // Wait for navigation to order-success.
      await waitFor(async () => {
        return page.url().includes("/order-success");
      }, { message: "order placement reaches order-success", timeoutMs: 90000 });

      const finalUrl = page.url();
      if (!finalUrl.includes("/order-success")) {
        const alert = await page.locator("#errorMsg, #checkoutFormMessage, [role=alert]").innerText().catch(() => "");
        throw new Error(`Browser order placement did not reach order-success (${finalUrl}).${alert ? ` Message: ${alert}` : ""}`);
      }

      const receiptOrderId = new URL(finalUrl).searchParams.get("orderId");
      assert.ok(receiptOrderId, "order-success should carry an orderId");
      assert.strictEqual(receiptOrderId, placedOrderId, `the redirect must name the placed order ${placedOrderId}, got ${receiptOrderId}`);

      // The placed order itself: an Egyptian cash order in EGP.
      const order = await adminAuthed(`/api/v1/admin/orders/${encodeURIComponent(orderId)}`);
      assert.ok(order.ok, `order fetch failed: ${order.status} ${JSON.stringify(order.body)}`);
      const orderRow = order.body.data ?? order.body;
      assert.strictEqual(orderRow.currencyCode, "EGP", `expected an EGP order, got ${JSON.stringify(orderRow.currencyCode)}`);
      assert.strictEqual(orderRow.shippingCountryCode, "EG", `expected an EG destination, got ${JSON.stringify(orderRow.shippingCountryCode)}`);
      assert.strictEqual(orderRow.paymentMethod, "cod", `expected cash on delivery, got ${JSON.stringify(orderRow.paymentMethod)}`);
      assert.strictEqual(orderRow.status, "pending", `expected a pending order, got ${JSON.stringify(orderRow.status)}`);
      assert.strictEqual(orderRow.totalAmountMinor, ORDER_TOTAL_MINOR, `expected order total ${ORDER_TOTAL_MINOR} minor, got ${JSON.stringify(orderRow.totalAmountMinor)}`);
      assert.strictEqual(orderRow.shippingAmountMinor, SHIPPING_MAJOR * 100, `expected shipping ${SHIPPING_MAJOR * 100} minor, got ${JSON.stringify(orderRow.shippingAmountMinor)}`);

      // Verify exact persisted payment plan via API (source of truth).
      const plan = await adminAuthed(`/api/v1/admin/orders/${encodeURIComponent(orderId)}/payments`);
      assert.ok(plan.ok, `payment plan fetch failed: ${plan.status} ${JSON.stringify(plan.body)}`);
      const planBody = plan.body.data ?? plan.body;
      const planRow = planBody.plan ?? planBody.payment_plan ?? planBody;
      // The plan keeps its amounts in minor units; the presentation fields
      // beside them are the currency's major units. The deposit is the amount
      // the buyer actually paid up front; codDepositAmountMinor is the
      // configured amount in minor units before the qualifying basis caps it.
      const depositMinor = planRow.depositAmount != null ? Math.round(planRow.depositAmount * 100) : null;
      const configuredDepositMinor = planRow.codDepositAmountMinor ?? null;
      const balanceMinor = planRow.balanceDueMinor ?? (planRow.balanceDue != null ? Math.round(planRow.balanceDue * 100) : null);
      const totalMinor = planRow.totalAmountMinor ?? (planRow.totalAmount != null ? Math.round(planRow.totalAmount * 100) : null);
      assert.strictEqual(depositMinor, EXPECTED_DEPOSIT_MINOR, `expected deposit ${EXPECTED_DEPOSIT_MINOR} minor, got ${JSON.stringify(planRow)}`);
      assert.strictEqual(configuredDepositMinor, EXPECTED_DEPOSIT_MINOR, `expected configured deposit ${EXPECTED_DEPOSIT_MINOR} minor, got ${JSON.stringify(planRow)}`);
      assert.strictEqual(balanceMinor, EXPECTED_BALANCE_MINOR, `expected balance ${EXPECTED_BALANCE_MINOR} minor, got ${JSON.stringify(planRow)}`);
      assert.strictEqual(totalMinor, ORDER_TOTAL_MINOR, `expected order total ${ORDER_TOTAL_MINOR} minor, got ${JSON.stringify(planRow)}`);
      // The plan is a manual cash plan, still open, and it qualifies only the
      // merchandise that carries the required policy.
      assert.strictEqual(planRow.kind, "manual", `expected a manual cash plan, got ${JSON.stringify(planRow.kind)}`);
      assert.strictEqual(planRow.status, "pending", `expected a pending plan, got ${JSON.stringify(planRow.status)}`);
      assert.strictEqual(planRow.qualifyingMerchandiseMinor, PRODUCT_PRICE_MAJOR * 100, `expected qualifying merchandise ${PRODUCT_PRICE_MAJOR * 100} minor, got ${JSON.stringify(planRow.qualifyingMerchandiseMinor)}`);
      // The plan names the qualifying products as a list.
      const qualifyingProductIds = planRow.qualifyingProductIds ?? [];
      assert.ok(Array.isArray(qualifyingProductIds), `the plan must carry the qualifying product ids as a list, got ${JSON.stringify(planRow.qualifyingProductIds)}`);
      assert.deepEqual(qualifyingProductIds, [createdProductId], `the plan must qualify only the fixture product ${createdProductId}, got ${JSON.stringify(qualifyingProductIds)}`);
    } catch (error) {
      bodyFailure = error;
    } finally {
      try {
        await context.close();
      } catch (error) {
        cleanupFailure = error;
      }
      // The order this test placed is a fixture too, and it is closed even
      // when closing the buyer context fails. Orders are never deleted - they
      // are the store's audit trail - so the fixture is cancelled, without a
      // message to a customer that never existed.
      if (orderId) {
        try {
          const cancelled = await adminAuthed(`/api/v1/admin/orders/${encodeURIComponent(orderId)}/status`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: { status: "cancelled", reason: "other", notifyCustomer: false },
          });
          if (!cancelled.ok) cleanupFailure ??= new Error(`order cleanup failed: ${cancelled.status} ${JSON.stringify(cancelled.body)}`);
        } catch (error) {
          cleanupFailure ??= error;
        }
      }
    }
    if (bodyFailure) throw bodyFailure;
    if (cleanupFailure) throw cleanupFailure;
  });
});
