import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

const DB_FILE = "/tmp/e2e-final-persist/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";
const MIGRATIONS_DIR = join(process.cwd(), "packages/database/migrations");

const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

const files = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith(".sql") && !f.includes("/postgres/")).sort();

let appliedCount = 0, errorCount = 0, skippedCount = 0;

for (const file of files) {
  const version = parseInt(file.match(/^(\d+)/)[1], 10);

  try {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const statements = sql.split("--> statement-breakpoint");

    db.exec("BEGIN TRANSACTION;");
    try {
      for (const stmt of statements) {
        const trimmed = stmt.trim();
        if (!trimmed) continue;
        // Skip INSERT INTO scalius_schema_migrations - migrations self-insert
        if (trimmed.toUpperCase().includes("INSERT INTO SCALIUS_SCHEMA_MIGRATIONS")) {
          continue;
        }
        // Skip ALTER TABLE ADD CONSTRAINT (SQLite doesn't support it)
        if (trimmed.toUpperCase().includes("ALTER TABLE") && trimmed.toUpperCase().includes("ADD CONSTRAINT")) {
          continue;
        }
        db.exec(trimmed);
      }
      db.exec("COMMIT;");
      appliedCount++;
    } catch (e) {
      db.exec("ROLLBACK;");
      throw e;
    }
  } catch (e) {
    errorCount++;
    console.error("  ERROR v" + version + " " + file + ": " + e.message.substring(0, 200));
    skippedCount++;
  }
}

console.log("Done: " + appliedCount + " applied, " + skippedCount + " skipped, " + errorCount + " errors");

// Verify
const count = db.prepare("SELECT COUNT(*) as c FROM scalius_schema_migrations").get();
console.log("Migration rows:", count.c);
const maxVer = db.prepare("SELECT MAX(version) as v FROM scalius_schema_migrations").get();
console.log("Max version:", maxVer.v);

const tables = ["categories", "products", "payment_plans", "settings", "checkout_authority", "product_variants", "orders", "delivery_zones", "sales_channels", "inventory_locations", "places"];
for (const t of tables) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
  console.log(exists ? "OK  " : "MISS", t);
}

const pCols = db.prepare("SELECT name FROM pragma_table_info('products')").all().map(r => r.name);
console.log("Products has cod_deposit_policy:", pCols.includes("cod_deposit_policy"));

const plCols = db.prepare("SELECT name FROM pragma_table_info('payment_plans')").all().map(r => r.name);
console.log("Payment plans has cod_deposit_amount:", plCols.includes("cod_deposit_amount"));
console.log("Payment plans has qualifying_merchandise_minor:", plCols.includes("qualifying_merchandise_minor"));

const sCols = db.prepare("SELECT name FROM pragma_table_info('settings')").all().map(r => r.name);
console.log("Settings has revision:", sCols.includes("revision"));

db.close();
