#!/usr/bin/env node
/**
 * Provision the Egyptian store the manual COD deposit browser acceptance needs.
 *
 * The browser suite (manual-cod-deposit-acceptance.browser.mjs) drives the real
 * admin dashboard and storefront, so it needs a real Egyptian store to drive:
 * an EGP store, the Egypt market at the root, cash on delivery, and a
 * "Standard" delivery method serving EG with a 60 fee. The suite asserts those
 * prerequisites and never creates them, so this script creates them.
 *
 *   pnpm test:browser:manual-cod-deposit-acceptance:bootstrap
 *   # or directly:
 *   node apps/storefront/scripts/manual-cod-deposit-acceptance.bootstrap.mjs
 *
 * Requires the dev stack to be running:
 *   pnpm dev                  (API :8787, storefront :4322, Mailpit :8025)
 *   pnpm --filter @scalius/admin-v2 dev   (dashboard :4323)
 *
 * Every step reads the store first and writes only what is missing, so the
 * script is idempotent: running it twice leaves the same store. It talks to
 * the admin API only — no direct database writes and no migration framework.
 *
 * Credentials come from the environment and are never hardcoded:
 *   LOCAL_ADMIN_EMAIL, LOCAL_ADMIN_PASSWORD
 *
 * The script mutates store settings, so it refuses to run unless the target
 * proves to be an isolated local acceptance store (see
 * manual-cod-deposit-acceptance.bootstrap-safety.mjs):
 *   SCALIUS_EGYPT_ACCEPTANCE=1     explicit opt-in, required
 *   SCALIUS_WRANGLER_STATE=<dir>   the isolated local wrangler state directory
 * Optional overrides: SCALIUS_API_URL (default http://127.0.0.1:8787),
 * SCALIUS_ADMIN_URL (default http://localhost:4323, the browser origin).
 * Both URLs must stay local, and the store must be empty.
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertAcceptanceEnvironmentReady,
  assertEmptyAcceptanceStore,
  repositoryRootFrom,
} from "./manual-cod-deposit-acceptance.bootstrap-safety.mjs";

let ADMIN_EMAIL = null;
let ADMIN_PASSWORD = null;
let API = "http://127.0.0.1:8787";
let ADMIN_ORIGIN = "http://localhost:4323";

const MARKET_HANDLE = "egypt";
const MARKET_NAME = "Egypt";
const MARKET_LOCALE = "en";
const STORE_COUNTRY = "EG";
const STORE_CURRENCY = "EGP";
const STORE_CURRENCY_SYMBOL = "EGP";
const DELIVERY_METHOD_NAME = "Standard";
const DELIVERY_FEE_MAJOR = 60;
const COD_PAYMENT_METHOD = "cod";

let adminCookies = [];

/** The envelope every admin route returns: { success, data }. */
function unwrap(body) {
  if (body && typeof body === "object" && body.data !== undefined) return body.data;
  return body;
}

async function json(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "content-type": body !== undefined ? "application/json" : undefined,
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, body: data, text, setCookie: res.headers.getSetCookie() ?? [] };
}

/** Sign in like the browser suite does: Better Auth email sign-in, session cookies. */
async function signInAdmin() {
  const res = await json("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: ADMIN_ORIGIN },
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, rememberMe: true },
  });
  assert.strictEqual(res.ok, true, `admin sign-in failed: ${res.status} ${res.text}`);
  const cookies = [];
  for (const header of res.setCookie) {
    const pair = header.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) cookies.push({ name: pair.slice(0, eq), value: pair.slice(eq + 1) });
  }
  assert.ok(cookies.length > 0, "admin sign-in returned no session cookies");
  return cookies;
}

async function adminJson(path, { method = "GET", body } = {}) {
  const cookieHeader = adminCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  const res = await json(path, { method, body, headers: { cookie: cookieHeader, origin: ADMIN_ORIGIN } });
  if (!res.ok) {
    throw new Error(`admin ${method} ${path} failed: ${res.status} ${res.text}`);
  }
  return unwrap(res.body);
}

function log(step, detail) {
  console.log(`- ${step}: ${detail}`);
}

// ── The market: the root URL belongs to the backup market, so it becomes Egypt ──

async function readMarkets() {
  const markets = await adminJson("/api/v1/admin/settings/markets");
  return markets.items ?? [];
}

/**
 * Free the Egypt country and the egypt handle for the backup market.
 *
 * A country belongs to one market, and only the backup market is sold at the
 * root URL, so the Egyptian store is the backup market renamed: its country
 * becomes EG and its handle becomes egypt.
 */
async function ensureEgyptianMarket() {
  const markets = await readMarkets();
  const backup = markets.find((market) => market.isBackup);
  assert.ok(backup, "the store has no backup market to turn into the Egyptian one");

  for (const market of markets.filter((each) => !each.isBackup && (each.countries ?? []).includes(STORE_COUNTRY))) {
    if ((market.countries ?? []).length > 1) {
      const countries = market.countries.filter((code) => code !== STORE_COUNTRY);
      await adminJson(`/api/v1/admin/settings/markets/${encodeURIComponent(market.id)}`, {
        method: "PATCH",
        body: { expectedRevision: market.revision, countries },
      });
      log("market country", `${market.id} no longer serves ${STORE_COUNTRY}`);
      continue;
    }
    // The market served EG alone: deleting it hands the country back, and the
    // server refuses when the market took orders.
    await adminJson(`/api/v1/admin/settings/markets/${encodeURIComponent(market.id)}?expectedRevision=${market.revision}`, {
      method: "DELETE",
    });
    log("market removed", `${market.id} served ${STORE_COUNTRY} alone`);
  }

  for (const market of markets.filter((each) => !each.isBackup && each.handle === MARKET_HANDLE)) {
    const marketsNow = await readMarkets();
    const taken = new Set(marketsNow.map((each) => each.handle));
    let candidate = `${MARKET_HANDLE}-alt`;
    let suffix = 2;
    while (taken.has(candidate)) {
      candidate = `${MARKET_HANDLE}-alt-${suffix}`;
      suffix += 1;
    }
    const current = marketsNow.find((each) => each.id === market.id);
    await adminJson(`/api/v1/admin/settings/markets/${encodeURIComponent(market.id)}`, {
      method: "PATCH",
      body: { expectedRevision: current.revision, handle: candidate },
    });
    log("market handle", `${market.id} renamed to ${candidate}`);
  }

  const current = (await readMarkets()).find((market) => market.id === backup.id);
  const presence = current.presence ?? null;
  const body = { expectedRevision: current.revision };
  if (current.handle !== MARKET_HANDLE) body.handle = MARKET_HANDLE;
  if (current.name !== MARKET_NAME) body.name = MARKET_NAME;
  if (!(current.countries ?? []).includes(STORE_COUNTRY)) body.countries = [STORE_COUNTRY];
  if (current.status !== "active") body.status = "active";
  if (!presence || presence.value !== "" || presence.locale !== MARKET_LOCALE) {
    body.presence = { value: "", locale: MARKET_LOCALE };
  }
  if (Object.keys(body).length === 1) {
    log("market", `already the Egyptian one (${current.id})`);
    return;
  }
  const saved = await adminJson(`/api/v1/admin/settings/markets/${encodeURIComponent(current.id)}`, {
    method: "PATCH",
    body,
  });
  log("market", `${saved.market.handle} (${saved.market.name}) serves ${saved.market.countries.join(", ")}`);
}

/** The shop prices in EGP: the market currency follows the shop currency. */
async function ensureStoreCurrency() {
  const currency = await adminJson("/api/v1/admin/settings/currency");
  if (currency.currencyCode === STORE_CURRENCY) {
    log("currency", `already ${STORE_CURRENCY}`);
    return;
  }
  // A market that sells in its own currency pins the shop currency: it goes
  // back to the shop currency first.
  const markets = await readMarkets();
  for (const market of markets.filter((each) => !each.isBackup && each.currencyCode && each.currencyCode !== currency.currencyCode)) {
    await adminJson(`/api/v1/admin/settings/markets/${encodeURIComponent(market.id)}`, {
      method: "PATCH",
      body: { expectedRevision: market.revision, currencyCode: null },
    });
    log("market currency", `${market.id} sells in the shop currency now`);
  }
  await adminJson("/api/v1/admin/settings/currency", {
    method: "POST",
    body: {
      expectedRevision: currency.revision,
      currencyCode: STORE_CURRENCY,
      currencySymbol: STORE_CURRENCY_SYMBOL,
    },
  });
  log("currency", `shop currency is ${STORE_CURRENCY}`);
}

/** Cash on delivery has to be an enabled method for the buyer to see it. */
async function ensureCashOnDelivery() {
  const methods = await adminJson("/api/v1/admin/settings/payment-methods");
  const enabled = methods.enabledMethods ?? [];
  if (enabled.includes(COD_PAYMENT_METHOD)) {
    log("payment methods", "cash on delivery is already enabled");
    return;
  }
  const body = {
    enabledMethods: [...enabled, COD_PAYMENT_METHOD],
    defaultMethod: methods.defaultMethod ?? COD_PAYMENT_METHOD,
    expectedRevision: methods.revision,
  };
  if (methods.netTerms !== undefined) body.netTerms = methods.netTerms;
  await adminJson("/api/v1/admin/settings/payment-methods", { method: "POST", body });
  log("payment methods", "cash on delivery is enabled");
}

/** The "Standard" delivery method serving EG with a 60 fee. */
async function ensureStandardDelivery() {
  const shipping = await adminJson("/api/v1/admin/settings/shipping-methods");
  const zones = shipping.zones ?? [];
  const zone = zones.find((each) => (each.regions ?? []).some((region) => region.countryCode === STORE_COUNTRY));

  const rateInput = (rate) => ({
    id: rate.id,
    name: rate.name,
    fee: rate.fee,
    freeOver: rate.freeOver ?? null,
    rateSource: rate.rateSource,
    rateService: rate.rateService ?? null,
    fallbackFee: rate.fallbackFee ?? null,
    description: rate.description ?? null,
    kind: rate.kind,
    pickupAddress: rate.pickupAddress ?? null,
    pickupHours: rate.pickupHours ?? null,
    isActive: rate.isActive,
  });

  const standardRate = (rates) => rates.find((rate) => rate.name === DELIVERY_METHOD_NAME
    && rate.fee === DELIVERY_FEE_MAJOR && rate.isActive);

  if (!zone) {
    const created = await adminJson("/api/v1/admin/settings/shipping-methods", {
      method: "POST",
      body: {
        name: MARKET_NAME,
        regions: [{ countryCode: STORE_COUNTRY }],
        locationIds: [],
        rates: [{
          name: DELIVERY_METHOD_NAME,
          fee: DELIVERY_FEE_MAJOR,
          rateSource: "flat",
          kind: "delivery",
          isActive: true,
        }],
      },
    });
    log("delivery", `zone ${created.id} serves ${STORE_COUNTRY} with ${DELIVERY_METHOD_NAME} ${DELIVERY_FEE_MAJOR}`);
    return;
  }

  const rates = zone.rates ?? [];
  if (standardRate(rates)) {
    log("delivery", `zone ${zone.id} already has the ${DELIVERY_METHOD_NAME} ${DELIVERY_FEE_MAJOR} rate`);
    return;
  }

  const kept = rates.filter((rate) => rate.name !== DELIVERY_METHOD_NAME);
  await adminJson(`/api/v1/admin/settings/shipping-methods/${encodeURIComponent(zone.id)}`, {
    method: "PUT",
    body: {
      expectedRevision: zone.revision,
      name: zone.name,
      regions: zone.regions.map((region) => ({
        countryCode: region.countryCode,
        adminArea: region.adminArea ?? null,
        postalPrefix: region.postalPrefix ?? null,
      })),
      locationIds: (zone.locations ?? []).map((location) => location.id),
      rates: [
        ...kept.map(rateInput),
        {
          name: DELIVERY_METHOD_NAME,
          fee: DELIVERY_FEE_MAJOR,
          rateSource: "flat",
          kind: "delivery",
          isActive: true,
        },
      ],
    },
  });
  log("delivery", `zone ${zone.id} now has the ${DELIVERY_METHOD_NAME} ${DELIVERY_FEE_MAJOR} rate`);
}

/** The same prerequisites the browser suite asserts, read the same way. */
async function verifyPrerequisites() {
  const config = unwrap((await json("/api/v1/checkout/config")).body);
  const codGateway = (config.gateways ?? []).find((gateway) => gateway.id === COD_PAYMENT_METHOD);
  const methods = unwrap((await json("/api/v1/shipping-methods")).body).shippingMethods ?? [];
  const egMethods = methods.filter((method) => (method.countries ?? []).some((country) => country.code === STORE_COUNTRY));
  const egMethod = egMethods.find((method) => method.name === DELIVERY_METHOD_NAME);

  const missing = [];
  if (config.currency?.code !== STORE_CURRENCY) missing.push(`store currency ${STORE_CURRENCY} (got ${config.currency?.code ?? "none"})`);
  if (config.market?.handle !== MARKET_HANDLE) missing.push(`the ${MARKET_HANDLE} market (got ${config.market?.handle ?? "none"})`);
  if (!codGateway) {
    missing.push("a cash on delivery gateway");
  } else {
    if (!(codGateway.countries ?? []).includes(STORE_COUNTRY)) missing.push(`cash on delivery serving ${STORE_COUNTRY}`);
    if (!(codGateway.currencies ?? []).includes(STORE_CURRENCY)) missing.push(`cash on delivery charging ${STORE_CURRENCY}`);
  }
  if (egMethods.length === 0) {
    missing.push(`a delivery method serving ${STORE_COUNTRY}`);
  } else if (!egMethod) {
    missing.push(`a delivery method named ${DELIVERY_METHOD_NAME}`);
  } else if (egMethod.fee !== DELIVERY_FEE_MAJOR) {
    missing.push(`the ${DELIVERY_METHOD_NAME} ${STORE_COUNTRY} delivery fee ${DELIVERY_FEE_MAJOR} (got ${egMethod.fee})`);
  }
  assert.deepEqual(missing, [], [
    "the store is still missing the prerequisites the acceptance suite needs:",
    ...missing.map((entry) => `- ${entry}`),
  ].join("\n"));

  console.log("");
  console.log(`Egyptian store ready: ${config.currency.code}, market ${config.market.handle}, cash on delivery in ${config.currency.code}, ${DELIVERY_METHOD_NAME} ${DELIVERY_FEE_MAJOR} for ${STORE_COUNTRY}.`);
  console.log(`Run the suite with: pnpm test:browser:manual-cod-deposit-acceptance`);
}

/**
 * Fetch all items from a cursor-paginated admin endpoint.
 * Uses limit=100 and follows pageInfo.endCursor until hasNextPage is false.
 * Short-circuits when the predicate returns true for any item.
 * Pagination errors fail closed (throw).
 */
export async function fetchAllPaginatedAdmin(path, { method = "GET", body, predicate, baseUrl } = {}) {
  const allItems = [];
  let after = undefined;
  const apiBase = baseUrl ?? API;
  const seenCursors = new Set();

  while (true) {
    const queryParams = new URLSearchParams({ limit: "100" });
    if (after) queryParams.set("after", after);
    const fullPath = `${path}?${queryParams.toString()}`;
    const url = `${apiBase}${fullPath}`;

    const cookieHeader = adminCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        "content-type": body !== undefined ? "application/json" : undefined,
        cookie: cookieHeader,
        origin: ADMIN_ORIGIN,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`admin ${method} ${fullPath} failed: ${response.status} ${text}`);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {
      throw new Error(`admin ${method} ${fullPath} returned invalid JSON: ${text.slice(0, 200)}`);
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(`admin ${method} ${fullPath} returned non-object response`);
    }
    // Require standard success envelope: { success: true, data: { ... } }
    if (data.success !== true) {
      throw new Error(`admin ${method} ${fullPath} returned unsuccessful response: success=${data.success}`);
    }
    if (data.data === undefined || data.data === null || typeof data.data !== "object" || Array.isArray(data.data)) {
      throw new Error(`admin ${method} ${fullPath} missing or invalid data object`);
    }
    const unwrapped = data.data;
    // Require orders array specifically
    if (!Array.isArray(unwrapped.orders)) {
      throw new Error(`admin ${method} ${fullPath} missing or invalid orders array`);
    }
    const items = unwrapped.orders;
    allItems.push(...items);

    if (predicate) {
      for (const item of items) {
        if (predicate(item)) return { items: allItems, found: true, totalScanned: allItems.length };
      }
    }

    // Require pageInfo object
    const pageInfo = unwrapped.pageInfo;
    if (!pageInfo || typeof pageInfo !== "object" || Array.isArray(pageInfo)) {
      throw new Error(`admin ${method} ${fullPath} missing or invalid pageInfo`);
    }
    // Require hasNextPage to be a boolean
    if (typeof pageInfo.hasNextPage !== "boolean") {
      throw new Error(`admin ${method} ${fullPath} pageInfo.hasNextPage must be a boolean`);
    }
    if (!pageInfo.hasNextPage) break;

    // Require endCursor to be a non-empty string when hasNextPage is true
    const endCursor = pageInfo.endCursor;
    if (typeof endCursor !== "string" || endCursor.length === 0) {
      throw new Error(`admin ${method} ${fullPath} endCursor must be a non-empty string`);
    }
    // Detect cursor cycles
    if (seenCursors.has(endCursor)) {
      throw new Error(`Cursor cycle detected: repeated endCursor "${endCursor}" in response from ${url}`);
    }
    seenCursors.add(endCursor);
    after = endCursor;
  }

  return { items: allItems, found: false, totalScanned: allItems.length };
}

/** The acceptance store must be empty: the script rewrites store settings. */
async function assertTargetStoreIsEmpty() {
  const products = await adminJson("/api/v1/admin/products");
  const ordersResult = await fetchAllPaginatedAdmin("/api/v1/admin/orders", {
    predicate: (order) => order && order.status !== "cancelled",
  });
  assertEmptyAcceptanceStore({
    products: products.products ?? [],
    orders: ordersResult.items,
    scanComplete: !ordersResult.found,
  });
}

async function main() {
  const environment = assertAcceptanceEnvironmentReady({
    env: process.env,
    repoRoot: repositoryRootFrom(import.meta.url),
  });
  API = environment.apiUrl;
  ADMIN_ORIGIN = environment.adminUrl;

  ADMIN_EMAIL = process.env.LOCAL_ADMIN_EMAIL;
  ADMIN_PASSWORD = process.env.LOCAL_ADMIN_PASSWORD;
  assert.ok(ADMIN_EMAIL, "LOCAL_ADMIN_EMAIL must be set to the local admin email");
  assert.ok(ADMIN_PASSWORD, "LOCAL_ADMIN_PASSWORD must be set to the local admin password");

  adminCookies = await signInAdmin();
  await assertTargetStoreIsEmpty();
  await ensureEgyptianMarket();
  await ensureStoreCurrency();
  await ensureCashOnDelivery();
  await ensureStandardDelivery();
  await verifyPrerequisites();
}

const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
