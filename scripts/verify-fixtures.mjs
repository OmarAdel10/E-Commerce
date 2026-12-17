import { DatabaseSync } from "node:sqlite";

const DB_FILE = "/tmp/e2e-pty/v3/d1/miniflare-D1DatabaseObject/df6385c5e50e92ff4c006320d292e3797db0eba33cd2a82201ceba4137773e19.sqlite";

const db = new DatabaseSync(DB_FILE);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = OFF;");

const now = Math.floor(Date.now() / 1000);
const ts = "e2e" + now.toString(36);

// Check what's already there
const existingProducts = db.prepare("SELECT id, name, slug, cod_deposit_policy FROM products").all();
console.log("Existing products:", existingProducts.length);
existingProducts.forEach(p => console.log("  ", p.id, p.name, p.cod_deposit_policy));

const existingSettings = db.prepare("SELECT id, key, value, category FROM settings WHERE key = 'document' AND category = 'checkout'").all();
console.log("Existing settings:", existingSettings.length);

db.close();
