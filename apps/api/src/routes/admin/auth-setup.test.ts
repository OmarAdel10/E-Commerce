import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { AppError } from "@scalius/core/errors";
import {
  createSqliteD1Database,
  type SqliteTestDatabase,
} from "@scalius/database/testing/sqlite-d1";
import { ADMIN_SETUP_TOKEN_HEADER } from "@scalius/shared/setup-token";
import {
  deriveRuntimeSecret,
  RUNTIME_SECRET_PURPOSES,
} from "@scalius/shared/runtime-secrets";
import { deriveRuntimeSecretSync } from "../../runtime/runtime-env";
import { authSetupRoutes } from "./auth-management";

const SETUP_TOKEN = "expected-admin-setup-token-for-tests";
const PASSWORD = "CorrectHorseBattery123!";

describe("first-admin setup authentication", () => {
  let fixture: SqliteTestDatabase;

  beforeEach(() => {
    fixture = createSqliteD1Database();
  });

  afterEach(() => fixture.sqlite.close());

  function appWithRoutes() {
    const app = new OpenAPIHono<{ Bindings: Env }>();
    app.use("*", async (c, next) => {
      c.set("db" as never, fixture.db as never);
      await next();
    });
    app.onError((error, c) => {
      if (error instanceof AppError) {
        return c.json(
          { success: false, error: { code: error.code, message: error.message } },
          error.status as ContentfulStatusCode,
        );
      }
      return c.json(
        { success: false, error: { code: "internal_error", message: "Unexpected error" } },
        500 as ContentfulStatusCode,
      );
    });
    app.route("/", authSetupRoutes);
    return app;
  }

  function testEnv(overrides: Record<string, unknown> = {}): Env {
    return {
      DB: fixture.binding,
      BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef0123456789abcdef",
      CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      ADMIN_SETUP_TOKEN: SETUP_TOKEN,
      ...overrides,
    } as unknown as Env;
  }

  function setupRequest({
    token,
    ip = "203.0.113.10",
    email = "first-admin@example.com",
  }: {
    token?: string;
    ip?: string;
    email?: string;
  } = {}) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    };
    if (token !== undefined) headers[ADMIN_SETUP_TOKEN_HEADER] = token;
    return new Request("http://localhost/", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "First Admin",
        email,
        password: PASSWORD,
      }),
    });
  }

  async function setupStatus(env: Env) {
    const response = await appWithRoutes().request(
      "http://localhost/",
      { method: "GET", headers: { "cf-connecting-ip": "203.0.113.20" } },
      env,
    );
    expect(response.status).toBe(200);
    const json = await response.json() as {
      success: boolean;
      data: { adminExists: boolean; setupTokenRequired: boolean };
    };
    return json.data;
  }

  it("rejects first-admin setup without a token when PLATFORM_CONFIG is undefined", async () => {
    const env = testEnv();
    const response = await appWithRoutes().fetch(setupRequest(), env);

    expect(response.status).toBe(403);
    const json = await response.json() as { success: boolean; error: { message: string } };
    expect(json.success).toBe(false);
    expect(json.error.message).toBe("A valid setup token is required to complete first-admin setup.");
    expect(await setupStatus(env)).toMatchObject({ adminExists: false, setupTokenRequired: true });
  });

  it("rejects first-admin setup with an incorrect token when PLATFORM_CONFIG is undefined", async () => {
    const env = testEnv();
    const response = await appWithRoutes().fetch(
      setupRequest({ token: "incorrect-token" }),
      env,
    );

    expect(response.status).toBe(403);
    expect(await setupStatus(env)).toMatchObject({ adminExists: false });
  });

  it("rejects first-admin setup with an empty token header", async () => {
    const env = testEnv();
    const response = await appWithRoutes().fetch(
      setupRequest({ token: "" }),
      env,
    );

    expect(response.status).toBe(403);
    const json = await response.json() as { success: boolean; error: { message: string } };
    expect(json.error.message).toBe("A valid setup token is required to complete first-admin setup.");
    expect(await setupStatus(env)).toMatchObject({ adminExists: false });
  });

  it("rejects first-admin setup with a whitespace-only token header", async () => {
    const env = testEnv();
    const response = await appWithRoutes().fetch(
      setupRequest({ token: "   " }),
      env,
    );

    expect(response.status).toBe(403);
    const json = await response.json() as { success: boolean; error: { message: string } };
    expect(json.error.message).toBe("A valid setup token is required to complete first-admin setup.");
    expect(await setupStatus(env)).toMatchObject({ adminExists: false });
  });

  it("accepts first-admin setup with a valid token when PLATFORM_CONFIG is undefined", async () => {
    const env = testEnv();
    const app = appWithRoutes();
    const response = await app.fetch(setupRequest({ token: SETUP_TOKEN }), env);

    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain(SETUP_TOKEN);
    const json = JSON.parse(text) as { success: boolean; data: { userId: string } };
    expect(json.success).toBe(true);
    expect(json.data.userId).toBeTruthy();
    expect(await setupStatus(env)).toMatchObject({ adminExists: true });
  });

  it("derives an identical setup token synchronously and asynchronously and the route accepts it", async () => {
    // Non-production fixture master; the derived value is never logged or asserted by value.
    const master = "test-master-secret-for-derivation-tests";
    const purpose = RUNTIME_SECRET_PURPOSES.ADMIN_SETUP_TOKEN;
    const syncDerived = deriveRuntimeSecretSync(master, purpose);
    const asyncDerived = await deriveRuntimeSecret(master, purpose);
    expect(syncDerived).toBe(asyncDerived);

    const env = testEnv({ ADMIN_SETUP_TOKEN: syncDerived });
    const response = await appWithRoutes().fetch(
      setupRequest({ token: asyncDerived }),
      env,
    );

    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain(syncDerived);
  });

  it("rejects setup without a token when setupTokenRequired is true", async () => {
    const env = testEnv({
      PLATFORM_CONFIG: { setupTokenRequired: true },
    });
    const response = await appWithRoutes().fetch(setupRequest(), env);

    expect(response.status).toBe(403);
  });

  it("still rejects setup without a token when setupTokenRequired is false", async () => {
    const env = testEnv({
      PLATFORM_CONFIG: { setupTokenRequired: false },
    });
    const response = await appWithRoutes().fetch(setupRequest(), env);

    expect(response.status).toBe(403);
    expect(await setupStatus(env)).toMatchObject({ adminExists: false, setupTokenRequired: true });
  });

  it("still rejects setup with an incorrect token when setupTokenRequired is false", async () => {
    const env = testEnv({
      PLATFORM_CONFIG: { setupTokenRequired: false },
    });
    const response = await appWithRoutes().fetch(
      setupRequest({ token: "wrong-token" }),
      env,
    );

    expect(response.status).toBe(403);
  });

  it("blocks setup when an administrator already exists, even with a valid token", async () => {
    fixture.sqlite.exec(`
      INSERT INTO "user" (id, name, email, is_super_admin)
      VALUES ('existing-admin', 'Existing Admin', 'existing@example.com', 1)
    `);
    const env = testEnv();
    const response = await appWithRoutes().fetch(
      setupRequest({ token: SETUP_TOKEN }),
      env,
    );

    expect(response.status).toBe(403);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toBe("An admin user already exists. Please use the login page.");
  });

  it("enforces the setup rate limit before validating the token", async () => {
    const env = testEnv({
      PLATFORM_CONFIG: { setupTokenRequired: true },
    });
    const app = appWithRoutes();
    const ip = "203.0.113.99";

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.fetch(setupRequest({ token: "wrong-token", ip }), env);
      expect(response.status).toBe(403);
    }

    const limited = await app.fetch(setupRequest({ token: SETUP_TOKEN, ip }), env);
    expect(limited.status).toBe(429);
    const json = await limited.json() as { error: { code: string; message: string } };
    expect(json.error.code).toBe("rate_limited");
    expect(json.error.message).toContain("Too many setup attempts");
    expect(await setupStatus(env)).toMatchObject({ adminExists: false });
  });

  it("fails closed when the runtime setup token is unavailable", async () => {
    const env = testEnv({ ADMIN_SETUP_TOKEN: undefined });
    const response = await appWithRoutes().fetch(
      setupRequest({ token: SETUP_TOKEN }),
      env,
    );

    expect(response.status).toBe(503);
  });
});
