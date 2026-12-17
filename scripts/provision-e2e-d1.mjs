import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { createHash } from "crypto";

const DB_FILE = "/tmp/e2e-d1-persist/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";
const MIGRATIONS_DIR = join(process.cwd(), "packages/database/migrations");

const db = new DatabaseSync(DB_FILE);

// Performance pragmas
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

// Create migrations table if not exists
db.exec(`
  CREATE TABLE IF NOT EXISTS scalius_schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    source_sha256 TEXT NOT NULL,
    applied_at INTEGER DEFAULT (cast(strftime('%s','now') as int)) NOT NULL
  );
`);

// Get already applied migrations
const appliedRows = db.prepare("SELECT version FROM scalius_schema_migrations").all();
const applied = new Set(appliedRows.map(r => r.version));

const files = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql") && !f.includes("/postgres/"))
  .sort();

let appliedCount = 0;
let skippedCount = 0;
let errorCount = 0;

for (const file of files) {
  const version = parseInt(file.match(/^(\d+)/)[1], 10);

  if (applied.has(version)) {
    skippedCount++;
    continue;
  }

  try {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const statements = sql.split("--> statement-breakpoint");

    db.exec("BEGIN TRANSACTION;");
    try {
      for (const stmt of statements) {
        const trimmed = stmt.trim();
        if (trimmed) {
          db.exec(trimmed);
        }
      }
      // Only insert migration record if not already there (migration files may self-insert)
      const alreadyRecorded = db.prepare("SELECT 1 FROM scalius_schema_migrations WHERE version = ?").get(version);
      if (!alreadyRecorded) {
        const sha = createHash("sha256").update(sql).digest("hex");
        db.prepare(
          "INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (?, ?, ?)"
        ).run(version, file.replace(".sql", ""), sha);
      }
      db.exec("COMMIT;");
      appliedCount++;
    } catch (e) {
      db.exec("ROLLBACK;");
      throw e;
    }
  } catch (e) {
    errorCount++;
    console.error(`  ERROR v${version} ${file}: ${e.message.substring(0, 150)}`);
  }
}

console.log(`Done: ${appliedCount} applied, ${skippedCount} skipped, ${errorCount} errors`);

// Verify final state
const count = db.prepare("SELECT COUNT(*) as c FROM scalius_schema_migrations").get();
console.log("Total migration rows:", count.c);
const maxVer = db.prepare("SELECT MAX(version) as v FROM scalius_schema_migrations").get();
console.log("Max version:", maxVer.v);

// Check key tables
const tables = ["categories", "products", "payment_plans", "settings", "checkout_authority", "product_variants", "orders", "delivery_zones", "sales_channels", "inventory_locations", "places"];
for (const t of tables) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
  console.log(exists ? "OK  " : "MISS", t);
}

// Check key columns
const productsCols = db.prepare("SELECT name FROM pragma_table_info('products')").all().map(r => r.name);
console.log("Products has cod_deposit_policy:", productsCols.includes("cod_deposit_policy"));

const plansCols = db.prepare("SELECT name FROM pragma_table_info('payment_plans')").all().map(r => r.name);
console.log("Payment plans has cod_deposit_amount:", plansCols.includes("cod_deposit_amount"));
console.log("Payment plans has qualifying_merchandise_minor:", plansCols.includes("qualifying_merchandise_minor"));

const settingsCols = db.prepare("SELECT name FROM pragma_table_info('settings')").all().map(r => r.name);
console.log("Settings has revision:", settingsCols.includes("revision"));

// Check settings rows
const settingsCount = db.prepare("SELECT COUNT(*) as c FROM settings").get();
console.log("Settings rows:", settingsCount.c);

db.close();
