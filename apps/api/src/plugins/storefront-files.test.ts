import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  pluginStorefrontFileKey,
  pluginStorefrontIndexKey,
  readPluginStorefrontFile,
} from "./storefront-files";

const getPluginInstallation = vi.hoisted(() => vi.fn());
vi.mock("@scalius/core/modules/plugins", () => ({ getPluginInstallation }));

const { storefrontRoutes } = await import("../routes/storefront");

const PLUGIN_ID = "demo";
const VERSION = "1.2.3";
const RELEASE = "a".repeat(64);

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class FakePrivateBucket {
  readonly objects = new Map<string, string | Uint8Array>();
  readonly get = vi.fn(async (key: string) => {
    const value = this.objects.get(key);
    if (value === undefined) return null;
    if (typeof value === "string") {
      return { text: async () => value };
    }
    const arr = value as Uint8Array<ArrayBuffer>;
    return {
      arrayBuffer: async () => arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength),
      body: new Blob([arr]).stream(),
    };
  });
  readonly head = vi.fn(async () => null);
  readonly put = vi.fn(async () => undefined);
  readonly delete = vi.fn(async () => undefined);
  readonly list = vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }));
}

function addFile(
  bucket: FakePrivateBucket,
  pluginId: string,
  version: string,
  release: string,
  path: string,
  bytes: Uint8Array,
) {
  const digest = sha256(bytes);
  bucket.objects.set(
    pluginStorefrontFileKey(pluginId, version, release, path),
    bytes,
  );
  return digest;
}

function writeIndex(
  bucket: FakePrivateBucket,
  pluginId: string,
  version: string,
  release: string,
  entries: Record<string, string>,
) {
  bucket.objects.set(
    pluginStorefrontIndexKey(pluginId, version, release),
    JSON.stringify(entries),
  );
}

function install(overrides: Record<string, unknown> = {}) {
  getPluginInstallation.mockResolvedValue({
    pluginId: PLUGIN_ID,
    version: VERSION,
    source: "upload",
    bundleSha256: RELEASE,
    ...overrides,
  });
}

function envFor(bucket: FakePrivateBucket): Pick<Env, "PRIVATE_BUCKET"> {
  return { PRIVATE_BUCKET: bucket as unknown as R2Bucket };
}

async function setupValidFile(path = "storefront.js", text = "export const ok = 1;\n") {
  const bucket = new FakePrivateBucket();
  const bytes = new TextEncoder().encode(text);
  const digest = addFile(bucket, PLUGIN_ID, VERSION, RELEASE, path, bytes);
  writeIndex(bucket, PLUGIN_ID, VERSION, RELEASE, { [path]: digest });
  install();
  return { bucket, bytes };
}

describe("plugin storefront private file allowlist", () => {
  beforeEach(() => {
    getPluginInstallation.mockReset();
  });

  it("builds private keys only from validated plugin/version/release/path segments", () => {
    const fileKey = pluginStorefrontFileKey(
      PLUGIN_ID,
      VERSION,
      RELEASE,
      "public/logo.svg",
    );
    expect(fileKey).toBe(
      `private/plugins/${PLUGIN_ID}/${VERSION}/${RELEASE}/storefront/public/logo.svg`,
    );
    expect(pluginStorefrontIndexKey(PLUGIN_ID, VERSION, RELEASE)).toBe(
      `private/plugins/${PLUGIN_ID}/${VERSION}/${RELEASE}/storefront.json`,
    );

    const badSegments = ["", ".", "..", "../x", "a/b", "a\\b", "a?b", "a#b", "a%2e", "a\u0000b", "x".repeat(201)];
    for (const bad of badSegments) {
      expect(() => pluginStorefrontFileKey(bad, VERSION, RELEASE, "storefront.js")).toThrow();
      expect(() => pluginStorefrontFileKey(PLUGIN_ID, bad, RELEASE, "storefront.js")).toThrow();
      expect(() => pluginStorefrontFileKey(PLUGIN_ID, VERSION, "A".repeat(64), "storefront.js")).toThrow();
      expect(() => pluginStorefrontFileKey(PLUGIN_ID, VERSION, RELEASE.slice(0, 63), "storefront.js")).toThrow();
    }
    const badPaths = [
      "",
      ".",
      "..",
      "../admin.js",
      "public/../secret.svg",
      "public/%2e%2e/secret.svg",
      "public\\secret.svg",
      "public/a?x=1",
      "public/a#x",
      "public/a\u0000.svg",
      "public/a b.svg",
      "public/a/",
      "public//a.svg",
      "secret.txt",
      "islands/Upper.js",
      `public/${"a".repeat(201)}.svg`,
    ];
    for (const bad of badPaths) {
      expect(() => pluginStorefrontFileKey(PLUGIN_ID, VERSION, RELEASE, bad)).toThrow();
    }
  });

  it("serves only the exact indexed file for the current release and verifies its digest", async () => {
    const { bucket, bytes } = await setupValidFile();
    const result = await readPluginStorefrontFile(
      envFor(bucket),
      {} as never,
      PLUGIN_ID,
      RELEASE,
      "storefront.js",
    );
    expect(result).not.toBeNull();
    expect(result!.contentType).toBe("text/javascript; charset=utf-8");
    expect(Array.from(result!.bytes)).toEqual(Array.from(bytes));
    expect(bucket.get.mock.calls.map(([key]) => key)).toEqual([
      pluginStorefrontIndexKey(PLUGIN_ID, VERSION, RELEASE),
      pluginStorefrontFileKey(PLUGIN_ID, VERSION, RELEASE, "storefront.js"),
    ]);
    for (const [key] of bucket.get.mock.calls) {
      expect(key).toMatch(/^private\/plugins\/demo\/1\.2\.3\//);
      expect(key).not.toMatch(/^media\//);
    }
  });

  it("rejects missing/mismatched index entries and non-own properties", async () => {
    const { bucket } = await setupValidFile();
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "styles.css")).toBeNull();

    bucket.objects.set(
      pluginStorefrontIndexKey(PLUGIN_ID, VERSION, RELEASE),
      JSON.stringify({ __proto__: { "storefront.js": sha256("x") } }),
    );
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    bucket.objects.set(
      pluginStorefrontIndexKey(PLUGIN_ID, VERSION, RELEASE),
      JSON.stringify({ "storefront.js": "not-a-digest" }),
    );
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    bucket.objects.set(
      pluginStorefrontIndexKey(PLUGIN_ID, VERSION, RELEASE),
      "not json",
    );
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();
  });

  it("rejects digest mismatches and missing file objects", async () => {
    const { bucket } = await setupValidFile();
    bucket.objects.set(
      pluginStorefrontFileKey(PLUGIN_ID, VERSION, RELEASE, "storefront.js"),
      new TextEncoder().encode("tampered"),
    );
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    bucket.objects.delete(pluginStorefrontFileKey(PLUGIN_ID, VERSION, RELEASE, "storefront.js"));
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();
  });

  it("rejects traversal/encoded/unsupported paths before touching storage", async () => {
    const { bucket } = await setupValidFile();
    for (const path of [
      "../storefront.js",
      "public/%2e%2e/storefront.js",
      "public\\storefront.js",
      "storefront.js?x=1",
      "storefront.js#x",
      "public/logo.txt",
      "public/a b.svg",
      "public/\u0000.svg",
      `public/${"a".repeat(201)}.svg`,
    ]) {
      expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, path)).toBeNull();
    }
    expect(bucket.get).not.toHaveBeenCalled();
    expect(getPluginInstallation).not.toHaveBeenCalled();
  });

  it("rejects missing, bundled, cross-release and old-release installations", async () => {
    const { bucket } = await setupValidFile();

    getPluginInstallation.mockResolvedValue(null);
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    install({ source: "bundled" });
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    install({ bundleSha256: "b".repeat(64) });
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    install({ bundleSha256: "c".repeat(64) });
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, "c".repeat(64), "storefront.js")).toBeNull();

    install({ version: "../1.2.3" });
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, "storefront.js")).toBeNull();

    install({ pluginId: "other" });
    expect(getPluginInstallation).toHaveBeenCalledWith({}, PLUGIN_ID);
    expect(await readPluginStorefrontFile(envFor(bucket), {} as never, "other", RELEASE, "storefront.js")).toBeNull();
  });

  it("never reads arbitrary private or media keys", async () => {
    const { bucket } = await setupValidFile();
    for (const path of ["bundle.zip", "admin.json", "public/../storefront.js"]) {
      expect(await readPluginStorefrontFile(envFor(bucket), {} as never, PLUGIN_ID, RELEASE, path)).toBeNull();
    }
    // Keys are always built from the allowlist and the current installation.
    expect(bucket.objects.size).toBe(2);
  });

  it("serves JS from the route with immutable release caching and nosniff", async () => {
    const { bucket, bytes } = await setupValidFile();
    const response = await storefrontRoutes.request(
      `http://localhost/extensions/${PLUGIN_ID}/${RELEASE}?path=storefront.js`,
      {},
      { PRIVATE_BUCKET: bucket } as unknown as Env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("adds a sandbox CSP for indexed SVG files", async () => {
    const { bucket, bytes } = await setupValidFile("public/logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    const response = await storefrontRoutes.request(
      `http://localhost/extensions/${PLUGIN_ID}/${RELEASE}?path=public/logo.svg`,
      {},
      { PRIVATE_BUCKET: bucket } as unknown as Env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(response.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("returns a no-store 404 when the index does not authorize the file", async () => {
    const { bucket } = await setupValidFile();
    for (const path of ["styles.css", "../storefront.js", "public/%2e%2e/x.svg"]) {
      const response = await storefrontRoutes.request(
        `http://localhost/extensions/${PLUGIN_ID}/${RELEASE}?path=${encodeURIComponent(path)}`,
        {},
        { PRIVATE_BUCKET: bucket } as unknown as Env,
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Type")).toContain("application/json");
    }
  });
});
