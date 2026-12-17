import { describe, expect, it, vi } from "vitest";
import { readinessRoutes } from "./readiness";

function bucket(name: string, listImpl?: () => Promise<unknown>) {
  return {
    name,
    list: vi.fn(listImpl ?? (async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }))),
    head: vi.fn(),
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  } as unknown as R2Bucket & { list: ReturnType<typeof vi.fn> };
}

function envWith(overrides: Record<string, unknown> = {}): Env {
  return {
    SCALIUS_SECRET: "a".repeat(64),
    CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    ...overrides,
  } as unknown as Env;
}

async function readyz(env: Env) {
  const response = await readinessRoutes.request("http://localhost/readyz", {}, env);
  const body = await response.json() as {
    status: string;
    checks: Record<string, { status: string; detail?: string }>;
  };
  return { response, body };
}

describe("readiness R2 bucket checks", () => {
  it("checks both MEDIA_BUCKET and PRIVATE_BUCKET", async () => {
    const media = bucket("media");
    const privateBucket = bucket("private");
    const { body } = await readyz(envWith({ MEDIA_BUCKET: media, PRIVATE_BUCKET: privateBucket }));
    expect(body.checks.r2_media!).toMatchObject({ status: "ok", detail: "list limit 1" });
    expect(body.checks.r2_private!).toMatchObject({ status: "ok", detail: "list limit 1" });
    expect(media.list).toHaveBeenCalledWith({ limit: 1 });
    expect(privateBucket.list).toHaveBeenCalledWith({ limit: 1 });
  });

  it("reports missing PRIVATE_BUCKET without falling back to MEDIA_BUCKET", async () => {
    const media = bucket("media");
    const { response, body } = await readyz(envWith({ MEDIA_BUCKET: media }));
    expect(body.checks.r2_media!.status).toBe("ok");
    expect(body.checks.r2_private).toEqual({ status: "missing", detail: "binding is not configured" });
    expect(media.list).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
  });

  it("reports missing MEDIA_BUCKET without falling back to PRIVATE_BUCKET", async () => {
    const privateBucket = bucket("private");
    const { body } = await readyz(envWith({ PRIVATE_BUCKET: privateBucket }));
    expect(body.checks.r2_media).toEqual({ status: "missing", detail: "binding is not configured" });
    expect(body.checks.r2_private!.status).toBe("ok");
    expect(privateBucket.list).toHaveBeenCalledTimes(1);
  });

  it("reports probe errors for each bucket independently", async () => {
    const media = bucket("media", async () => {
      throw new Error("media down");
    });
    const privateBucket = bucket("private");
    const { body } = await readyz(envWith({ MEDIA_BUCKET: media, PRIVATE_BUCKET: privateBucket }));
    expect(body.checks.r2_media!.status).toBe("error");
    expect(body.checks.r2_private!.status).toBe("ok");
  });
});
