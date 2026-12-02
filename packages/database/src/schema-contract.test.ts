import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import {
    CURRENT_DATABASE_SCHEMA,
    CURRENT_DATABASE_SCHEMA_MIGRATIONS,
    assertDatabaseSchemaCompatible,
    DATABASE_SCHEMA_LEGACY_BASELINE,
} from "./schema-contract";
import { products } from "./schema/products";
import { paymentPlans } from "./schema/orders";

/** The CHECK constraints the schema declares for a table, by name. */
function checkNames(table: Parameters<typeof getTableConfig>[0]): string[] {
    return getTableConfig(table).checks.map((check) => check.name);
}

describe("CURRENT_DATABASE_SCHEMA — version contract", () => {
    it("is at version 194 (0194_payment_plan_cod_deposit_snapshot_immutable)", () => {
        expect(CURRENT_DATABASE_SCHEMA.version).toBe(194);
        expect(CURRENT_DATABASE_SCHEMA.name).toBe("0194_payment_plan_cod_deposit_snapshot_immutable");
    });
});

describe("CURRENT_DATABASE_SCHEMA_MIGRATIONS — migration 190 entry", () => {
    it("includes migration 190 with the expected source sha256", () => {
        const migration190 = CURRENT_DATABASE_SCHEMA_MIGRATIONS.find((m) => m.version === 190);
        expect(migration190).toBeDefined();
        expect(migration190!.name).toBe("0190_striped_puppet_master");
        expect(migration190!.sourceSha256).toBe(
            "59ee55d643e98a3bc7d0e0dd4a46f75bb354123319eb90ce30b87043e97f83e5",
        );
    });

    it("has 145 migrations (versions 50 through 194)", () => {
        expect(CURRENT_DATABASE_SCHEMA_MIGRATIONS.length).toBe(145);
    });

    it("versions are sequential from 50 to 194", () => {
        for (let i = 0; i < CURRENT_DATABASE_SCHEMA_MIGRATIONS.length; i += 1) {
            expect(CURRENT_DATABASE_SCHEMA_MIGRATIONS[i]!.version).toBe(50 + i);
        }
    });

    it("every migration has a valid 64-char hex sourceSha256", () => {
        for (const migration of CURRENT_DATABASE_SCHEMA_MIGRATIONS) {
            expect(/^[a-f0-9]{64}$/.test(migration.sourceSha256)).toBe(true);
        }
    });
});

describe("assertDatabaseSchemaCompatible — validation", () => {
    const validRows = CURRENT_DATABASE_SCHEMA_MIGRATIONS.map((m) => ({
        version: m.version,
        name: m.name,
        sourceSha256: m.sourceSha256,
    }));

    it("accepts a complete valid migration ledger", () => {
        const result = assertDatabaseSchemaCompatible(validRows);
        expect(result.version).toBe(194);
        expect(result.name).toBe("0194_payment_plan_cod_deposit_snapshot_immutable");
    });

    it("rejects missing ledger", () => {
        expect(() => assertDatabaseSchemaCompatible(undefined)).toThrow(
            "Database schema migration authority is missing.",
        );
        expect(() => assertDatabaseSchemaCompatible([])).toThrow(
            "Database schema migration authority is missing.",
        );
    });

    it("rejects wrong row count", () => {
        expect(() => assertDatabaseSchemaCompatible(validRows.slice(0, -1))).toThrow(
            "Database schema migration ledger has 144 row(s); expected 145.",
        );
    });

    it("rejects a divergent sourceSha256 at version 194", () => {
        const tampered: Array<{ version: number; name: string; sourceSha256: string }> = [...validRows];
        tampered[tampered.length - 1] = {
            ...tampered[tampered.length - 1]!,
            sourceSha256: "0".repeat(64),
        };
        expect(() => assertDatabaseSchemaCompatible(tampered)).toThrow(
            "Database schema migration ledger diverges at version 194.",
        );
    });

    it("rejects a divergent name at version 194", () => {
        const tampered: Array<{ version: number; name: string; sourceSha256: string }> = [...validRows];
        tampered[tampered.length - 1] = {
            ...tampered[tampered.length - 1]!,
            name: "0194_tampered_name",
        };
        expect(() => assertDatabaseSchemaCompatible(tampered)).toThrow(
            "Database schema migration ledger diverges at version 194.",
        );
    });

    it("rejects a non-hex sourceSha256", () => {
        const tampered: Array<{ version: number; name: string; sourceSha256: string }> = [...validRows];
        tampered[tampered.length - 1] = {
            ...tampered[tampered.length - 1]!,
            sourceSha256: "not-a-valid-hash",
        };
        expect(() => assertDatabaseSchemaCompatible(tampered)).toThrow(
            "Database schema migration authority is invalid.",
        );
    });
});

describe("DATABASE_SCHEMA_LEGACY_BASELINE — legacy baseline", () => {
    it("has version 49 with valid sha256 hashes", () => {
        expect(DATABASE_SCHEMA_LEGACY_BASELINE.version).toBe(49);
        expect(DATABASE_SCHEMA_LEGACY_BASELINE.name).toBe("0049_checkout_side_effect_authority_fence");
        expect(/^[a-f0-9]{64}$/.test(DATABASE_SCHEMA_LEGACY_BASELINE.tursoSchemaSha256)).toBe(true);
        expect(/^[a-f0-9]{64}$/.test(DATABASE_SCHEMA_LEGACY_BASELINE.postgresSchemaSha256)).toBe(true);
    });
});

describe("the schema declares the checks the migrations install", () => {
    // The migrations install these checks on the database; the schema has to
    // declare the same ones, or a schema push would drop them.
    it("the product deposit policy check is declared", () => {
        expect(checkNames(products)).toContain("products_cod_deposit_policy_check");
    });

    it("the payment plan snapshot checks are declared", () => {
        const names = checkNames(paymentPlans);
        expect(names).toContain("payment_plans_qualifying_merchandise_minor_check");
        expect(names).toContain("payment_plans_cod_deposit_amount_check");
        expect(names).toContain("payment_plans_qualifying_product_ids_check");
    });
});
