import { describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync as SQLiteDatabase } from "node:sqlite";
import { readFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");

function applyMigration(sqlite: SQLiteDatabase, name: string): void {
    const sql = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
        const trimmed = statement.trim();
        if (trimmed) sqlite.prepare(trimmed).run();
    }
}

function exec(sqlite: SQLiteDatabase, sql: string): void {
    sqlite.prepare(sql).run();
}

/**
 * A payment plan as it exists after 0193: the deposit snapshot columns are
 * already there, 0194 only freezes them.
 */
function createSnapshotSchemaDatabase(): SQLiteDatabase {
    const sqlite = new SQLiteDatabase(":memory:");
    exec(sqlite, "CREATE TABLE orders (id text PRIMARY KEY)");
    exec(
        sqlite,
        "CREATE TABLE scalius_schema_migrations (version integer PRIMARY KEY, name text NOT NULL UNIQUE, source_sha256 text NOT NULL)",
    );
    exec(sqlite, `CREATE TABLE payment_plans (
        id text PRIMARY KEY,
        order_id text NOT NULL REFERENCES orders(id) ON DELETE cascade UNIQUE,
        total_amount_minor integer NOT NULL DEFAULT 0,
        deposit_amount_minor integer NOT NULL DEFAULT 0,
        balance_due_minor integer NOT NULL DEFAULT 0,
        deposit_paid_at integer,
        balance_paid_at integer,
        balance_due_date text,
        status text NOT NULL DEFAULT 'pending',
        kind text NOT NULL DEFAULT 'online',
        instructions text,
        percent integer,
        contact_snapshot text,
        cancelled_at integer,
        created_at integer NOT NULL DEFAULT (unixepoch()),
        updated_at integer NOT NULL DEFAULT (unixepoch()),
        qualifying_merchandise_minor integer NOT NULL DEFAULT 0,
        qualifying_product_ids text,
        cod_deposit_amount integer NOT NULL DEFAULT 0
    )`);
    exec(sqlite, "INSERT INTO orders (id) VALUES ('o1')");
    exec(
        sqlite,
        `INSERT INTO payment_plans (
            id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor,
            kind, status, qualifying_merchandise_minor, qualifying_product_ids, cod_deposit_amount
        ) VALUES ('plan_1', 'o1', 10000, 2000, 8000, 'manual', 'pending', 5000, '["prod_1"]', 2000)`,
    );
    return sqlite;
}

describe("migration 0194_payment_plan_cod_deposit_snapshot_immutable", () => {
    it("refuses an update of the qualifying merchandise", () => {
        const sqlite = createSnapshotSchemaDatabase();
        applyMigration(sqlite, "0194_payment_plan_cod_deposit_snapshot_immutable.sql");

        // The snapshot is the authority the order was placed with: rewriting
        // it would change the audit trail of an order that already exists.
        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET qualifying_merchandise_minor = 6000 WHERE id = 'plan_1'");
        }).toThrow(/payment plan deposit snapshot is immutable/);
    });

    it("refuses an update of the qualifying product ids", () => {
        const sqlite = createSnapshotSchemaDatabase();
        applyMigration(sqlite, "0194_payment_plan_cod_deposit_snapshot_immutable.sql");

        expect(() => {
            exec(sqlite, `UPDATE payment_plans SET qualifying_product_ids = '["prod_2"]' WHERE id = 'plan_1'`);
        }).toThrow(/payment plan deposit snapshot is immutable/);
    });

    it("refuses an update of the configured deposit amount", () => {
        const sqlite = createSnapshotSchemaDatabase();
        applyMigration(sqlite, "0194_payment_plan_cod_deposit_snapshot_immutable.sql");

        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET cod_deposit_amount = 3000 WHERE id = 'plan_1'");
        }).toThrow(/payment plan deposit snapshot is immutable/);
    });

    it("leaves the payment plan lifecycle writable", () => {
        const sqlite = createSnapshotSchemaDatabase();
        applyMigration(sqlite, "0194_payment_plan_cod_deposit_snapshot_immutable.sql");

        // Deposit recording, collection, cancellation and refunds all move the
        // lifecycle columns, never the snapshot.
        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET status = 'deposit_paid', deposit_paid_at = 1780000100 WHERE id = 'plan_1'");
        }).not.toThrow();
        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET status = 'paid', balance_paid_at = 1780000200 WHERE id = 'plan_1'");
        }).not.toThrow();
        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET status = 'cancelled', cancelled_at = 1780000300 WHERE id = 'plan_1'");
        }).not.toThrow();

        const row = sqlite
            .prepare("SELECT status, deposit_paid_at, balance_paid_at, cancelled_at FROM payment_plans WHERE id = 'plan_1'")
            .get() as Record<string, unknown>;
        expect(row.status).toBe("cancelled");
        expect(row.deposit_paid_at).toBe(1780000100);
        expect(row.balance_paid_at).toBe(1780000200);
        expect(row.cancelled_at).toBe(1780000300);
    });

    it("allows an update that keeps the snapshot unchanged", () => {
        const sqlite = createSnapshotSchemaDatabase();
        applyMigration(sqlite, "0194_payment_plan_cod_deposit_snapshot_immutable.sql");

        // Writing the same value is not a change of authority.
        expect(() => {
            exec(sqlite, "UPDATE payment_plans SET cod_deposit_amount = 2000, status = 'deposit_paid' WHERE id = 'plan_1'");
        }).not.toThrow();
    });
});
