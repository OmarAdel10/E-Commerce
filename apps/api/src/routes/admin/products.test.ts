// apps/api/src/routes/admin/products.test.ts
// Coverage tests for api/routes/admin/products.ts codDepositPolicy list filter
// (addresses coverage reviewer finding: api/routes/admin/products.ts codDepositPolicy filter untested)

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteD1Database, type SqliteTestDatabase } from "@scalius/database/testing/sqlite-d1";
import { adminProductsRoutes } from "./products";
import { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "@scalius/core/errors";
import type { ContentfulStatusCode } from "hono/utils/http-status";

describe("api/routes/admin/products.ts — codDepositPolicy filter", () => {
    let fixture: SqliteTestDatabase;

    beforeEach(() => {
        fixture = createSqliteD1Database();
    });

    afterEach(() => fixture.sqlite.close());

    function appWithDb() {
        const app = new OpenAPIHono<{ Bindings: Env }>();
        app.use("*", async (c, next) => {
            c.set("db" as never, fixture.db as never);
            await next();
        });
        app.onError((error: unknown, c: any) => {
            if (error instanceof AppError) {
                return c.json({ success: false, error: { code: error.code, message: error.message } }, error.status as ContentfulStatusCode);
            }
            return c.json({ success: false, error: { code: "internal_error", message: "Unexpected error" } }, 500 as ContentfulStatusCode);
        });
        app.route("/", adminProductsRoutes);
        return app;
    }

    const env = { CREDENTIAL_ENCRYPTION_KEY: "test-key-0123456789abcdef0123456789abcdef" } as unknown as Env;

    it("GET / accepts codDepositPolicy=required query parameter", async () => {
        const app = appWithDb();
        const response = await app.request("/?codDepositPolicy=required", {}, env);
        // Route should accept the parameter (200, not a validation 400)
        expect(response.status).toBe(200);
        const body = JSON.parse(await response.text()) as { success: boolean; data: { products: unknown[] } };
        expect(body.success).toBe(true);
        expect(Array.isArray(body.data.products)).toBe(true);
    });

    it("GET / accepts codDepositPolicy=exempt query parameter", async () => {
        const app = appWithDb();
        const response = await app.request("/?codDepositPolicy=exempt", {}, env);
        expect(response.status).toBe(200);
        const body = JSON.parse(await response.text()) as { success: boolean; data: { products: unknown[] } };
        expect(body.success).toBe(true);
        expect(Array.isArray(body.data.products)).toBe(true);
    });

    it("GET / accepts codDepositPolicy=inherit query parameter", async () => {
        const app = appWithDb();
        const response = await app.request("/?codDepositPolicy=inherit", {}, env);
        expect(response.status).toBe(200);
        const body = JSON.parse(await response.text()) as { success: boolean; data: { products: unknown[] } };
        expect(body.success).toBe(true);
        expect(Array.isArray(body.data.products)).toBe(true);
    });

    it("GET / rejects invalid codDepositPolicy value", async () => {
        const app = appWithDb();
        const response = await app.request("/?codDepositPolicy=invalid", {}, env);
        expect(response.status).toBe(400);
        const body = JSON.parse(await response.text()) as { success: boolean; error: { name: string; message: string } };
        expect(body.success).toBe(false);
        // The refusal names the parameter and the policies it accepts.
        expect(body.error.name).toBe("ZodError");
        expect(body.error.message).toContain("codDepositPolicy");
        expect(body.error.message).toContain("inherit");
    });

    it("GET / filters the listed rows by codDepositPolicy", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const create = async (name: string, slug: string, codDepositPolicy: string) => {
            const response = await app.request("/", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name,
                    description: null,
                    price: 100,
                    categoryId: "cat_1",
                    isActive: true,
                    canonicalPath: `/products/${slug}`,
                    slug,
                    media: [],
                    attributes: [],
                    additionalInfo: [],
                    customizationSchema: null,
                    isGiftCard: false,
                    metaTitle: null,
                    metaDescription: null,
                    noIndex: false,
                    excludeFromSitemap: false,
                    productCondition: "new",
                    codDepositPolicy,
                }),
            }, env);
            expect(response.status).toBe(201);
            const body = JSON.parse(await response.text()) as { data: { id: string } };
            return body.data.id;
        };
        const requiredId = await create("Required Product", "required-product", "required");
        const exemptId = await create("Exempt Product", "exempt-product", "exempt");

        const listResponse = await app.request("/?codDepositPolicy=required", {}, env);
        expect(listResponse.status).toBe(200);
        const listBody = JSON.parse(await listResponse.text()) as {
            data: { products: Array<{ id: string }> };
        };
        const listedIds = listBody.data.products.map((product) => product.id);
        expect(listedIds).toContain(requiredId);
        expect(listedIds).not.toContain(exemptId);

        const exemptResponse = await app.request("/?codDepositPolicy=exempt", {}, env);
        expect(exemptResponse.status).toBe(200);
        const exemptBody = JSON.parse(await exemptResponse.text()) as {
            data: { products: Array<{ id: string }> };
        };
        const exemptIds = exemptBody.data.products.map((product) => product.id);
        expect(exemptIds).toContain(exemptId);
        expect(exemptIds).not.toContain(requiredId);
    });

    it("POST / creates a product with codDepositPolicy=required", async () => {
        const app = appWithDb();
        // Seed settings, categories and shipping profile needed by createProduct
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const response = await app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Test Mug",
                description: "A ceramic mug",
                price: 300,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/test-mug",
                slug: "test-mug",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
                codDepositPolicy: "required",
            }),
        }, env);
        const responseText = await response.text();
        expect(response.status).toBe(201);
        const body = JSON.parse(responseText) as { data: { id: string } };
        const row = fixture.sqlite.prepare(
            "SELECT cod_deposit_policy FROM products WHERE id = ?"
        ).get(body.data.id) as { cod_deposit_policy: string };
        expect(row.cod_deposit_policy).toBe("required");
    });

    it("POST / creates a product with codDepositPolicy=exempt", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const response = await app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Test Service",
                description: "A setup service",
                price: 500,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/test-service",
                slug: "test-service",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
                codDepositPolicy: "exempt",
            }),
        }, env);
        const responseText = await response.text();
        expect(response.status).toBe(201);
        const body = JSON.parse(responseText) as { data: { id: string } };
        const row = fixture.sqlite.prepare(
            "SELECT cod_deposit_policy FROM products WHERE id = ?"
        ).get(body.data.id) as { cod_deposit_policy: string };
        expect(row.cod_deposit_policy).toBe("exempt");
    });

    it("PUT /{id} updates only codDepositPolicy on an existing product", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        // Create a product first
        const createResponse = await app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Test Product",
                description: null,
                price: 100,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/test-product",
                slug: "test-product",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
                codDepositPolicy: "inherit",
            }),
        }, env);
        const createResponseText = await createResponse.text();
        expect(createResponse.status).toBe(201);
        const createBody = JSON.parse(createResponseText) as { data: { id: string } };
        const productId = createBody.data.id;

        // Update only codDepositPolicy
        const updateResponse = await app.request(`/${productId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                id: productId,
                expectedAggregateRevision: 1,
                name: "Test Product",
                description: null,
                price: 100,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/test-product",
                slug: "test-product",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
                codDepositPolicy: "required",
            }),
        }, env);
        const updateResponseText = await updateResponse.text();
        expect(updateResponse.status).toBe(200);
        const row = fixture.sqlite.prepare(
            "SELECT cod_deposit_policy FROM products WHERE id = ?"
        ).get(productId) as { cod_deposit_policy: string };
        expect(row.cod_deposit_policy).toBe("required");
    });

    it("PATCH /{id}/sections/base stores only the deposit policy change", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const createResponse = await app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Test Product",
                description: null,
                price: 100,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/test-product",
                slug: "test-product",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
                codDepositPolicy: "inherit",
            }),
        }, env);
        expect(createResponse.status).toBe(201);
        const productId = (JSON.parse(await createResponse.text()) as { data: { id: string } }).data.id;

        // The bulk editor writes the policy on its own: one base-section field,
        // nothing else, against the revision the row was read at.
        let revision = 1;
        for (const policy of ["required", "exempt", "inherit"] as const) {
            const patchResponse = await app.request(`/${productId}/sections/base`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    section: "base",
                    expectedAggregateRevision: revision,
                    patch: { codDepositPolicy: policy },
                }),
            }, env);
            expect(patchResponse.status).toBe(200);
            const patchBody = JSON.parse(await patchResponse.text()) as { data: { aggregateRevision: number } };
            revision = patchBody.data.aggregateRevision;
            const row = fixture.sqlite.prepare(
                "SELECT cod_deposit_policy, name, price_minor, is_active, slug FROM products WHERE id = ?"
            ).get(productId) as {
                cod_deposit_policy: string;
                name: string;
                price_minor: number;
                is_active: number;
                slug: string;
            };
            expect(row.cod_deposit_policy).toBe(policy);
            // The policy is the only thing the section write may change: every
            // other base field stays as the product was created.
            expect(row.name).toBe("Test Product");
            expect(row.price_minor).toBe(10000);
            expect(row.is_active).toBe(1);
            expect(row.slug).toBe("test-product");
        }
    });

    it("POST / defaults the deposit policy to inherit when the body omits it", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const createResponse = await app.request("/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Product Without A Policy",
                description: null,
                price: 100,
                categoryId: "cat_1",
                isActive: true,
                canonicalPath: "/products/product-without-a-policy",
                slug: "product-without-a-policy",
                media: [],
                attributes: [],
                additionalInfo: [],
                customizationSchema: null,
                isGiftCard: false,
                metaTitle: null,
                metaDescription: null,
                noIndex: false,
                excludeFromSitemap: false,
                productCondition: "new",
            }),
        }, env);
        expect(createResponse.status).toBe(201);
        const productId = (JSON.parse(await createResponse.text()) as { data: { id: string } }).data.id;

        // A product the merchant never chose a policy for follows the store.
        const row = fixture.sqlite.prepare(
            "SELECT cod_deposit_policy FROM products WHERE id = ?"
        ).get(productId) as { cod_deposit_policy: string };
        expect(row.cod_deposit_policy).toBe("inherit");
    });

    it("POST /bulk-delete acts on the rows the deposit policy filter matches", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const create = async (name: string, slug: string, codDepositPolicy: string) => {
            const response = await app.request("/", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name,
                    description: null,
                    price: 100,
                    categoryId: "cat_1",
                    isActive: true,
                    canonicalPath: `/products/${slug}`,
                    slug,
                    media: [],
                    attributes: [],
                    additionalInfo: [],
                    customizationSchema: null,
                    isGiftCard: false,
                    metaTitle: null,
                    metaDescription: null,
                    noIndex: false,
                    excludeFromSitemap: false,
                    productCondition: "new",
                    codDepositPolicy,
                }),
            }, env);
            expect(response.status).toBe(201);
            const body = JSON.parse(await response.text()) as { data: { id: string } };
            return body.data.id;
        };
        const requiredId = await create("Required Product", "required-product", "required");
        const exemptId = await create("Exempt Product", "exempt-product", "exempt");

        // The dashboard sends the list's own filter for an "all matching" bulk action.
        const bulkResponse = await app.request("/bulk-delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matching: { filter: { codDepositPolicy: "required" } } }),
        }, env);
        expect(bulkResponse.status).toBe(200);
        const bulkBody = JSON.parse(await bulkResponse.text()) as {
            data: { outcomes: Array<{ id: string; status: string }> };
        };
        const actedIds = bulkBody.data.outcomes.map((outcome) => outcome.id);
        expect(actedIds).toContain(requiredId);
        expect(actedIds).not.toContain(exemptId);

        const trashed = fixture.sqlite.prepare(
            "SELECT id FROM products WHERE deleted_at IS NOT NULL"
        ).all() as Array<{ id: string }>;
        expect(trashed.map((row) => row.id)).toContain(requiredId);
        expect(trashed.map((row) => row.id)).not.toContain(exemptId);
    });

    it("GET /bulk-edit returns codDepositPolicy for each product", async () => {
        const app = appWithDb();
        fixture.sqlite.exec(`
            INSERT OR IGNORE INTO settings (id, category, key, value, type, revision)
            VALUES ('settings_currency', 'currency', 'document', '{"currencyCode":"BDT","currencySymbol":"BDT"}', 'document', 1);
            INSERT OR IGNORE INTO shipping_profiles (id, name, free_delivery)
            VALUES ('shp_default', 'Default', 0);
            INSERT OR IGNORE INTO categories (id, name, slug) VALUES ('cat_1', 'General', 'general');
            INSERT OR IGNORE INTO tax_classes (id) VALUES ('tax_1');
        `);
        const create = async (name: string, slug: string, codDepositPolicy: string) => {
            const response = await app.request("/", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name,
                    description: null,
                    price: 100,
                    categoryId: "cat_1",
                    isActive: true,
                    canonicalPath: `/products/${slug}`,
                    slug,
                    media: [],
                    attributes: [],
                    additionalInfo: [],
                    customizationSchema: null,
                    isGiftCard: false,
                    metaTitle: null,
                    metaDescription: null,
                    noIndex: false,
                    excludeFromSitemap: false,
                    productCondition: "new",
                    codDepositPolicy,
                }),
            }, env);
            expect(response.status).toBe(201);
            const body = JSON.parse(await response.text()) as { data: { id: string } };
            return body.data.id;
        };
        const requiredId = await create("Required Product", "required-product", "required");
        const exemptId = await create("Exempt Product", "exempt-product", "exempt");
        const inheritId = await create("Inherit Product", "inherit-product", "inherit");

        // The bulk editor reads the rows it edits, so every row must say which
        // deposit policy it carries: the editor writes the policy back.
        const response = await app.request(
            `/bulk-edit?ids=${requiredId},${exemptId},${inheritId},prod_missing`,
            {},
            env,
        );
        expect(response.status).toBe(200);
        const body = JSON.parse(await response.text()) as {
            data: { products: Array<{ id: string; codDepositPolicy: string }> };
        };
        const policies = new Map(
            body.data.products.map((product) => [product.id, product.codDepositPolicy]),
        );
        expect(policies.get(requiredId)).toBe("required");
        expect(policies.get(exemptId)).toBe("exempt");
        expect(policies.get(inheritId)).toBe("inherit");
        // A product that does not exist is not read back as a row.
        expect(policies.has("prod_missing")).toBe(false);
    });
});
