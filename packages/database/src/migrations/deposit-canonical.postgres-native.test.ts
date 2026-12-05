import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    NATIVE_POSTGRES_TEST_TIMEOUT,
    closeNativePostgres,
    createNativePostgres,
    nativePostgresUrl,
    type NativePostgres,
} from "../testing/postgres-native";
import { createMigratedSqlite } from "../testing/sqlite-d1";

/** The check constraints the deposit migrations add, on every provider. */
const DEPOSIT_CONSTRAINT_NAMES = [
    "products_cod_deposit_policy_check",
    "payment_plans_qualifying_merchandise_minor_check",
    "payment_plans_cod_deposit_amount_check",
    "payment_plans_qualifying_product_ids_check",
];

describe.skipIf(!nativePostgresUrl())("canonical PostgreSQL deposit authority", () => {
    let native: NativePostgres;

    beforeAll(async () => {
        native = await createNativePostgres({ label: "deposit_canonical" });
    }, NATIVE_POSTGRES_TEST_TIMEOUT);

    afterAll(async () => {
        await closeNativePostgres();
    }, NATIVE_POSTGRES_TEST_TIMEOUT);

    it("carries the historical settings authority triggers", async () => {
        const result = await native.client.query(
            `SELECT t.tgname AS name
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND NOT t.tgisinternal
             ORDER BY t.tgname`,
        );
        const names = (result.rows as Array<{ name: string }>).map((row) => row.name);

        // 0048 fences the settings documents and the tax settings: a store
        // that changes its checkout settings must invalidate the quotes that
        // were priced before the change.
        for (const trigger of [
            "settings_checkout_authority_insert",
            "settings_checkout_authority_update",
            "settings_checkout_authority_delete",
            "tax_settings_checkout_authority_insert",
            "tax_settings_checkout_authority_update",
            "tax_settings_checkout_authority_delete",
        ]) {
            expect(names, `${trigger} must exist on the canonical PostgreSQL schema`).toContain(trigger);
        }
    });

    it("carries the same authority triggers the SQLite schema carries", async () => {
        // The canonical PostgreSQL schema is compiled from the SQLite
        // migrations, so the checkout authority fences have to be the same on
        // both providers: a store that moves provider keeps its fences.
        const sqlite = createMigratedSqlite({ provider: "turso" });
        try {
            const sqliteTriggers = (
                sqlite
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
                    .all() as Array<{ name: string }>
            ).map((row) => row.name);
            const authorityTriggers = sqliteTriggers.filter((name) => name.includes("checkout_authority"));
            expect(authorityTriggers.length).toBeGreaterThan(0);

            const result = await native.client.query(
                `SELECT t.tgname AS name
                 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = current_schema() AND NOT t.tgisinternal AND t.tgname = ANY($1::text[])`,
                [authorityTriggers],
            );
            const postgresTriggers = (result.rows as Array<{ name: string }>).map((row) => row.name);
            expect(postgresTriggers.sort()).toEqual(authorityTriggers.sort());
        } finally {
            sqlite.close();
        }
    });

    it("carries the product policy authority fence", async () => {
        const result = await native.client.query(
            `SELECT t.tgname AS name
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND NOT t.tgisinternal AND t.tgname = $1`,
            ["products_cod_deposit_policy_checkout_authority_update"],
        );
        expect(result.rows).toHaveLength(1);
    });

    it("carries the deposit columns and the deposit constraint names", async () => {
        const columns = await native.client.query(
            `SELECT table_name, column_name, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND (table_name, column_name) IN (
                 ('products', 'cod_deposit_policy'),
                 ('payment_plans', 'qualifying_merchandise_minor'),
                 ('payment_plans', 'qualifying_product_ids'),
                 ('payment_plans', 'cod_deposit_amount')
               )
             ORDER BY table_name, column_name`,
        );
        expect(columns.rows).toHaveLength(4);
        const policy = columns.rows.find((row) => row.column_name === "cod_deposit_policy");
        expect(policy.is_nullable).toBe("NO");
        expect(String(policy.column_default)).toContain("inherit");
        const qualifying = columns.rows.find((row) => row.column_name === "qualifying_merchandise_minor");
        expect(qualifying.is_nullable).toBe("NO");
        expect(Number(qualifying.column_default)).toBe(0);

        const constraints = await native.client.query(
            `SELECT c.conname AS name
             FROM pg_constraint c
             JOIN pg_class t ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = current_schema() AND c.conname = ANY($1::text[])
             ORDER BY c.conname`,
            [DEPOSIT_CONSTRAINT_NAMES],
        );
        expect((constraints.rows as Array<{ name: string }>).map((row) => row.name)).toEqual(
            [...DEPOSIT_CONSTRAINT_NAMES].sort(),
        );
    });

    it("freezes the deposit snapshot and keeps the payment plan lifecycle writable", async () => {
        await native.client.query(
            "INSERT INTO orders (id, customer_name, customer_phone, requires_shipping) VALUES ('ord_native_snapshot', 'Native Buyer', '+8801700000000', 0)",
        );
        await native.client.query(
            `INSERT INTO payment_plans (
                id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor,
                kind, status, qualifying_merchandise_minor, qualifying_product_ids, cod_deposit_amount
            ) VALUES ('plan_native_snapshot', 'ord_native_snapshot', 10000, 2000, 8000, 'manual', 'pending', 5000, '["prod_1"]', 2000)`,
        );

        await expect(
            native.client.query(
                "UPDATE payment_plans SET qualifying_merchandise_minor = 6000 WHERE id = 'plan_native_snapshot'",
            ),
        ).rejects.toMatchObject({ code: "23514" });

        await expect(
            native.client.query(
                "UPDATE payment_plans SET cod_deposit_amount = 3000 WHERE id = 'plan_native_snapshot'",
            ),
        ).rejects.toMatchObject({ code: "23514" });

        // The lifecycle moves: deposit recorded, balance collected, cancelled.
        await expect(
            native.client.query(
                "UPDATE payment_plans SET status = 'deposit_paid', deposit_paid_at = 1780000100 WHERE id = 'plan_native_snapshot'",
            ),
        ).resolves.toBeDefined();
        await expect(
            native.client.query(
                "UPDATE payment_plans SET status = 'cancelled', cancelled_at = 1780000300 WHERE id = 'plan_native_snapshot'",
            ),
        ).resolves.toBeDefined();
    });

    it("keeps the product policy fence on the products table", async () => {
        const result = await native.client.query(
            `SELECT t.tgname AS name
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND NOT t.tgisinternal AND t.tgname = $1`,
            ["products_cod_deposit_policy_checkout_authority_update"],
        );
        expect(result.rows).toHaveLength(1);
    });

    it("fences a deposit policy change on the canonical schema", async () => {
        const before = await native.client.query(
            "SELECT revision FROM checkout_authority WHERE id = 'default'",
        );
        const revision = Number(before.rows[0]?.revision ?? 0);
        await native.client.query(
            "INSERT INTO products (id, name, slug) VALUES ('prod_native_fence', 'Fence', 'prod-native-fence')",
        );
        await native.client.query(
            "UPDATE products SET cod_deposit_policy = 'required' WHERE id = 'prod_native_fence'",
        );
        const after = await native.client.query(
            "SELECT revision FROM checkout_authority WHERE id = 'default'",
        );
        // The insert and the policy change each bump the authority once.
        expect(Number(after.rows[0]?.revision ?? 0)).toBe(revision + 2);
    });
});
