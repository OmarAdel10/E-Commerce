import { DatabaseSync } from "node:sqlite";

const DB_FILE = "/tmp/e2e-pty/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";

const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

const now = Math.floor(Date.now() / 1000);
const ts = "e2e" + now.toString(36);

// Clear existing test data
db.prepare("DELETE FROM settings WHERE id LIKE ?").run(`checkout_settings_${ts}%`);
db.prepare("DELETE FROM product_variants WHERE sku LIKE ?").run(`SKU-%${ts}`);
db.prepare("DELETE FROM products WHERE slug LIKE ?").run(`%-${ts}`);
db.prepare("DELETE FROM inventory_levels WHERE variant_id LIKE ?").run(`var_%${ts}`);
db.prepare("DELETE FROM shipping_methods WHERE id LIKE ?").run(`sm_${ts}%`);
db.prepare("DELETE FROM delivery_zones WHERE id LIKE ?").run(`dz_${ts}%`);
db.prepare("DELETE FROM places WHERE id LIKE ?").run(`city_${ts}%`);

// Egypt category (published)
db.prepare(
  "INSERT OR IGNORE INTO categories (id, name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'published', ?, ?)"
).run(`cat_eg_${ts}`, "Egypt Category", `egypt-${ts}`, now, now);

// Checkout settings
db.prepare(
  "INSERT OR IGNORE INTO settings (id, key, value, type, category, revision, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)"
).run(
  `checkout_settings_${ts}`,
  "document",
  JSON.stringify({ codDepositEnabled: true, codDepositDefaultProductPolicy: "selected" }),
  "json",
  "checkout",
  now
);

// Egypt delivery zone
db.prepare(
  "INSERT OR IGNORE INTO delivery_zones (id, name, revision, sort_order, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)"
).run(`dz_eg_${ts}`, "Egypt Zone", now, now);
db.prepare(
  "INSERT OR IGNORE INTO delivery_zone_regions (country_code, zone_id) VALUES ('EG', ?)"
).run(`dz_eg_${ts}`);

// Egypt shipping method
db.prepare(
  "INSERT OR IGNORE INTO shipping_methods (id, name, description, is_active, sort_order, created_at, updated_at, kind, zone_id, fee_minor) VALUES (?, ?, 'Standard shipping', 1, 0, ?, ?, 'delivery', ?, 0)"
).run(`sm_eg_${ts}`, "Standard Egypt", now, now, `dz_eg_${ts}`);

// Products
const products = [
  { id: `prod_required_eg_${ts}`, name: "Required EG Product", slug: `required-eg-${ts}`, policy: "required", price: 20000 },
  { id: `prod_exempt_eg_${ts}`, name: "Exempt EG Product", slug: `exempt-eg-${ts}`, policy: "exempt", price: 15000 },
  { id: `prod_inherit_eg_${ts}`, name: "Inherit EG Product", slug: `inherit-eg-${ts}`, policy: "inherit", price: 10000 },
];

for (const p of products) {
  db.prepare(
    `INSERT INTO products (id, name, slug, category_id, is_active, price_minor, cod_deposit_policy, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(p.id, p.name, p.slug, `cat_eg_${ts}`, p.price, p.policy, now, now);
}

// Variants - use actual column names, minimal set
const variants = [
  { id: `var_required_eg_${ts}`, productId: `prod_required_eg_${ts}`, sku: `SKU-REQ-EG-${ts}`, price: 20000 },
  { id: `var_exempt_eg_${ts}`, productId: `prod_exempt_eg_${ts}`, sku: `SKU-EXP-EG-${ts}`, price: 15000 },
  { id: `var_inherit_eg_${ts}`, productId: `prod_inherit_eg_${ts}`, sku: `SKU-INH-EG-${ts}`, price: 10000 },
];

for (const v of variants) {
  db.prepare(
    `INSERT INTO product_variants (id, product_id, sku, is_default, stock, price_minor, fulfillment_kind, created_at, updated_at) VALUES (?, ?, ?, 1, 100, ?, 'digital', ?, ?)`
  ).run(v.id, v.productId, v.sku, v.price, now, now);
}

// Inventory levels
for (const v of variants) {
  db.prepare(
    "INSERT OR IGNORE INTO inventory_levels (variant_id, location_id, on_hand, updated_at) VALUES (?, 'loc_default', 100, ?)"
  ).run(v.id, now);
}

console.log("All fixtures inserted successfully");
db.close();
