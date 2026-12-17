import { DatabaseSync } from "node:sqlite";

const DB_FILE = "/tmp/e2e-pty/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";

const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

const now = Math.floor(Date.now() / 1000);
const ts = "e2e" + now.toString(36);

console.log("=== Inserting ALL E2E test fixtures ===\n");

// 1. Egypt category (published)
db.prepare(
  "INSERT OR IGNORE INTO categories (id, name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'published', ?, ?)"
).run(`cat_eg_${ts}`, "Egypt Category", `egypt-${ts}`, now, now);
console.log("Category inserted");

// 2. Checkout settings - enable manual COD deposits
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
console.log("Checkout settings inserted");

// 3. Egypt delivery zone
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
console.log("Egypt delivery zone + shipping inserted");

// 4. BD delivery zone
db.prepare(
  "INSERT OR IGNORE INTO delivery_zones (id, name, revision, sort_order, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)"
).run(`dz_bd_${ts}`, "Bangladesh Zone", now, now);
db.prepare(
  "INSERT OR IGNORE INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', ?)"
).run(`dz_bd_${ts}`);

// BD shipping method
db.prepare(
  "INSERT OR IGNORE INTO shipping_methods (id, name, description, is_active, sort_order, created_at, updated_at, kind, zone_id, fee_minor) VALUES (?, ?, 'Standard shipping', 1, 0, ?, ?, 'delivery', ?, 0)"
).run(`sm_bd_${ts}`, "Standard BD", now, now, `dz_bd_${ts}`);
console.log("BD delivery zone + shipping inserted");

// 5. Egypt places
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'EG', 1, NULL, '{}', '{}', 1)"
).run(`city_eg_${ts}`, "Cairo");
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'EG', 2, ?, '{}', '{}', 1)"
).run(`zone_eg_${ts}`, "Cairo Governorate", `city_eg_${ts}`);
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'EG', 3, ?, '{}', '{}', 1)"
).run(`area_eg_${ts}`, "Heliopolis", `zone_eg_${ts}`);
console.log("Egypt places inserted");

// 6. BD places
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 1, NULL, '{}', '{}', 1)"
).run(`city_bd_${ts}`, "Dhaka");
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 2, ?, '{}', '{}', 1)"
).run(`zone_bd_${ts}`, "Dhaka District", `city_bd_${ts}`);
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 3, ?, '{}', '{}', 1)"
).run(`area_bd_${ts}`, "Gulshan", `zone_bd_${ts}`);
console.log("BD places inserted");

// 7. Products with cod_deposit_policy
const products = [
  { id: `prod_required_eg_${ts}`, name: "Required EG Product", slug: `required-eg-${ts}`, policy: "required", price: 20000 },
  { id: `prod_exempt_eg_${ts}`, name: "Exempt EG Product", slug: `exempt-eg-${ts}`, policy: "exempt", price: 15000 },
  { id: `prod_inherit_eg_${ts}`, name: "Inherit EG Product", slug: `inherit-eg-${ts}`, policy: "inherit", price: 10000 },
  { id: `prod_required_bd_${ts}`, name: "Required BD Product", slug: `required-bd-${ts}`, policy: "required", price: 1000 },
];

for (const p of products) {
  db.prepare(
    `INSERT INTO products (id, name, slug, category_id, is_active, price_minor, cod_deposit_policy, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(p.id, p.name, p.slug, `cat_eg_${ts}`, p.price, p.policy, now, now);
}
console.log("Products inserted");

// 8. Product variants
const variants = [
  { id: `var_required_eg_${ts}`, productId: `prod_required_eg_${ts}`, sku: `SKU-REQ-EG-${ts}`, price: 20000 },
  { id: `var_exempt_eg_${ts}`, productId: `prod_exempt_eg_${ts}`, sku: `SKU-EXP-EG-${ts}`, price: 15000 },
  { id: `var_inherit_eg_${ts}`, productId: `prod_inherit_eg_${ts}`, sku: `SKU-INH-EG-${ts}`, price: 10000 },
  { id: `var_required_bd_${ts}`, productId: `prod_required_bd_${ts}`, sku: `SKU-REQ-BD-${ts}`, price: 1000 },
];

for (const v of variants) {
  db.prepare(
    `INSERT INTO product_variants (id, product_id, sku, is_default, stock, price_minor, fulfillment_kind, created_at, updated_at) VALUES (?, ?, ?, 1, 100, ?, 'digital', ?, ?)`
  ).run(v.id, v.productId, v.sku, v.price, now, now);
}
console.log("Product variants inserted");

// 9. Inventory levels
for (const v of variants) {
  db.prepare(
    "INSERT OR IGNORE INTO inventory_levels (variant_id, location_id, on_hand, updated_at) VALUES (?, 'loc_default', 100, ?)"
  ).run(v.id, now);
}
console.log("Inventory levels inserted");

// 9. Verify
const catCount = db.prepare("SELECT COUNT(*) as c FROM categories WHERE slug LIKE ?").get([`%-${ts}`]);
console.log("\nCategories:", catCount.c);

const prodCount = db.prepare("SELECT COUNT(*) as c FROM products WHERE slug LIKE ?").get([`%-${ts}`]);
console.log("Products:", prodCount.c);

const varCount = db.prepare("SELECT COUNT(*) as c FROM product_variants WHERE sku LIKE ?").get([`%-${ts}`]);
console.log("Variants:", varCount.c);

const settingsCount = db.prepare("SELECT COUNT(*) as c FROM settings WHERE key = 'document' AND category = 'checkout'").get();
console.log("Settings:", settingsCount.c);

const smCount = db.prepare("SELECT COUNT(*) as c FROM shipping_methods").get();
console.log("Shipping methods:", smCount.c);

const dzCount = db.prepare("SELECT COUNT(*) as c FROM delivery_zones").get();
console.log("Delivery zones:", dzCount.c);

db.close();
console.log("\n=== ALL FIXTURES INSERTED SUCCESSFULLY ===");
