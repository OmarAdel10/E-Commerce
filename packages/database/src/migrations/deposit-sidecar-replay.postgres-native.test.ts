import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import {
    NATIVE_POSTGRES_TEST_TIMEOUT,
    closeNativePostgres,
    createNativePostgres,
    nativePostgresUrl,
    type NativePostgres,
} from "../testing/postgres-native";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");

describe.skipIf(!nativePostgresUrl())("PostgreSQL product policy sidecar replay", () => {
    let native: NativePostgres;

    beforeAll(async () => {
        native = await createNativePostgres({ label: "deposit_sidecar_replay" });
    }, NATIVE_POSTGRES_TEST_TIMEOUT);

    afterAll(async () => {
        await closeNativePostgres();
    }, NATIVE_POSTGRES_TEST_TIMEOUT);

    it("replays over a database that already carries the fence", async () => {
        // The canonical schema already carries the product policy fence, so a
        // sidecar replay over it must not fail on the trigger that is already
        // there: the migration has to be safe to re-run.
        const sidecar = readFileSync(
            join(MIGRATIONS_DIR, "postgres", "0192_product_checkout_authority_fence.sql"),
            "utf8",
        );
        await expect(native.client.query(sidecar)).resolves.toBeDefined();

        // A replay after a partial failure has to work as well: the migration
        // runner retries the artifact, and the trigger is already there.
        await native.client.query("DELETE FROM scalius_schema_migrations WHERE version = 192");
        await expect(native.client.query(sidecar)).resolves.toBeDefined();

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
});
