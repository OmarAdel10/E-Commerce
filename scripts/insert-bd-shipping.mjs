import { DatabaseSync } from "node:sqlite";

const DB_FILE = "/tmp/e2e-pty/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";

const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

const now = Math.floor(Date.now() / 1000);

// BD places
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 1, NULL, '{}', '{}', 1)"
).run("city_bd_e2e", "Dhaka");
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 2, ?, '{}', '{}', 1)"
).run("zone_bd_e2e", "Dhaka District", "city_bd_e2e");
db.prepare(
  "INSERT OR IGNORE INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES (?, ?, 'BD', 3, ?, '{}', '{}', 1)"
).run("area_bd_e2e", "Gulshan", "zone_bd_e2e");

// BD delivery zone
db.prepare(
  "INSERT OR IGNORE INTO delivery_zones (id, name, revision, sort_order, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)"
).run("dz_bd_e2e", "Bangladesh Zone", now, now);
db.prepare(
  "INSERT OR IGNORE INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', ?)"
).run("dz_bd_e2e");

// BD shipping method
db.prepare(
  "INSERT OR IGNORE INTO shipping_methods (id, name, description, is_active, sort_order, created_at, updated_at, kind, zone_id, fee_minor) VALUES (?, ?, 'Standard shipping', 1, 0, ?, ?, 'delivery', ?, 0)"
).run("sm_bd_e2e", "Standard BD", now, now, "dz_bd_e2e");

console.log("BD shipping configuration inserted");
db.close();
