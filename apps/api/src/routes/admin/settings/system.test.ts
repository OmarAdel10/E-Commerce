import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteD1Database, type SqliteTestDatabase } from "@scalius/database/testing/sqlite-d1";
import { systemSettingsRoutes } from "./system";
import { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "@scalius/core/errors";
import { maxMajorAmount } from "@scalius/shared/money";
import type { ContentfulStatusCode } from "hono/utils/http-status";

describe("admin settings system", () => {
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
    app.onError((error, c) => {
      if (error instanceof AppError) {
        return c.json({ success: false, error: { code: error.code, message: error.message } }, error.status as ContentfulStatusCode);
      }
      return c.json({ success: false, error: { code: "internal_error", message: "Unexpected error" } }, 500 as ContentfulStatusCode);
    });
    app.route("/", systemSettingsRoutes);
    return app;
  }

  const env = { CREDENTIAL_ENCRYPTION_KEY: "test-key-0123456789abcdef0123456789abcdef" } as unknown as Env;

  it("GET /checkout-readiness returns readiness diagnostics", async () => {
    const app = appWithDb();
    const response = await app.request("/checkout-readiness", {}, env);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { success: boolean; data: Record<string, unknown> };
    expect(json.success).toBe(true);
    expect(json.data).toHaveProperty("status");
    expect(json.data).toHaveProperty("issues");
  });

  it("GET /checkout-flow returns checkout flow settings", async () => {
    const app = appWithDb();
    const response = await app.request("/checkout-flow", {}, env);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { success: boolean; data: Record<string, unknown> };
    expect(json.success).toBe(true);
    expect(json.data).toHaveProperty("checkoutMode");
    expect(json.data).toHaveProperty("revision");
    // The global default product policy comes back with the settings, so the
    // dashboard reads the stored choice instead of assuming the default.
    expect(json.data.codDepositDefaultProductPolicy).toBe("all");
  });

  it("PUT /checkout-flow rejects mismatched expectedRevision with 409", async () => {
    const app = appWithDb();
    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        expectedRevision: 999,
      }),
    }, env);
    expect(response.status).toBe(409);
  });

  it("PUT /checkout-flow rejects codDepositPercent below 0 with 400", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositPercent: -1,
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(400);
  });

  it("PUT /checkout-flow accepts codDepositPercent of 0 (no deposit)", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositPercent: 0,
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(200);
  });

  it("PUT /checkout-flow accepts codDepositPercent of 1", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositPercent: 1,
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(200);
  });

  it("PUT /checkout-flow rejects deposit instructions over the length limit with 400", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositInstructions: "x".repeat(2001),
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(400);
  });

  it("saves fixed and percentage modes using the current revision and preserves the omitted amount", async () => {
    const app = appWithDb();
    async function read() {
      const response = await app.request("/checkout-flow", {}, env);
      expect(response.status).toBe(200);
      const body = await response.json() as { data: { revision: number; codDepositMode: string; codDepositAmount: number; codDepositPercent: number } };
      return body.data;
    }
    const save = (expectedRevision: number, mode: "fixed" | "percentage", amount: number) => app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositEnabled: true,
        codDepositMode: mode,
        ...(mode === "fixed" ? { codDepositAmount: amount } : { codDepositPercent: amount }),
        expectedRevision,
      }),
    }, env);

    const { revision } = await read();
    expect((await save(revision, "fixed", 75)).status).toBe(200);
    const fixed = await read();
    expect(fixed).toMatchObject({ codDepositMode: "fixed", codDepositAmount: 75 });
    expect((await save(revision, "percentage", 15)).status).toBe(409);
    expect(await read()).toEqual(fixed);

    expect((await save(fixed.revision, "percentage", 15)).status).toBe(200);
    expect(await read()).toMatchObject({ codDepositMode: "percentage", codDepositPercent: 15, codDepositAmount: 75 });
  });

  it("PUT /checkout-flow refuses a deposit amount above the money ceiling", async () => {
    const app = appWithDb();
    async function read() {
      const response = await app.request("/checkout-flow", {}, env);
      expect(response.status).toBe(200);
      const body = await response.json() as { data: { revision: number } };
      return body.data;
    }
    const save = (expectedRevision: number, amount: number) => app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: amount,
        expectedRevision,
      }),
    }, env);

    // The ceiling is the largest sum the money layer can carry in the store
    // currency: the store prices in BDT, two decimal places, so the ceiling
    // is 90 billion taka in major units.
    const ceiling = maxMajorAmount(2);
    const { revision } = await read();
    expect((await save(revision, ceiling)).status).toBe(200);

    // One above it cannot be carried, so the settings refuse it.
    const afterCeiling = await read();
    const refused = await save(afterCeiling.revision, ceiling + 1);
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { success: boolean; error: { code: string; message: string } };
    expect(body.success).toBe(false);
    expect(body.error.message).toContain("or less");
  });

  it("PUT /checkout-flow accepts codDepositDefaultProductPolicy = 'selected'", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: 500,
        codDepositPercent: 0,
        codDepositInstructions: "Pay via mobile wallet",
        codDepositDefaultProductPolicy: "selected",
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { success: boolean; data: { codDepositDefaultProductPolicy: string } };
    expect(json.data.codDepositDefaultProductPolicy).toBe("selected");
  });

  it("PUT /checkout-flow accepts codDepositDefaultProductPolicy = 'all'", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: 500,
        codDepositPercent: 0,
        codDepositInstructions: "Pay via mobile wallet",
        codDepositDefaultProductPolicy: "all",
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { success: boolean; data: { codDepositDefaultProductPolicy: string } };
    expect(json.data.codDepositDefaultProductPolicy).toBe("all");
  });

  it("PUT /checkout-flow rejects invalid codDepositDefaultProductPolicy with 400", async () => {
    const app = appWithDb();
    const getResp = await app.request("/checkout-flow", {}, env);
    const getJson = (await getResp.json()) as { success: boolean; data: { revision: number } };
    const revision = getJson.data.revision;

    const response = await app.request("/checkout-flow", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestCheckoutEnabled: true,
        checkoutMode: "all",
        partialPaymentEnabled: false,
        partialPaymentAmount: 0,
        codDepositEnabled: true,
        codDepositMode: "fixed",
        codDepositAmount: 500,
        codDepositPercent: 0,
        codDepositInstructions: "Pay",
        codDepositDefaultProductPolicy: "invalid",
        expectedRevision: revision,
      }),
    }, env);
    expect(response.status).toBe(400);
  });
});
