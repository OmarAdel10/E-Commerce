import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ACCEPTANCE_OPT_IN_VARIABLE,
  ACCEPTANCE_STATE_VARIABLE,
  assertEmptyAcceptanceStore,
  assertIsolatedAcceptanceEnvironment,
} from "./manual-cod-deposit-acceptance.bootstrap-safety.mjs";

// Ensure fetch is available in the test environment (Node 18+ has it natively)
if (typeof globalThis.fetch === "undefined") globalThis.fetch = fetch;
import {
  assertAcceptanceApiStateBinding,
  canonicalPath,
  isPathInside,
  selectBindingAncestor,
} from "./manual-cod-deposit-acceptance.state-binding.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDirectory, "../../..");
const bootstrapScript = join(scriptDirectory, "manual-cod-deposit-acceptance.bootstrap.mjs");
const safetyScript = join(scriptDirectory, "manual-cod-deposit-acceptance.bootstrap-safety.mjs");
const stateBindingScript = join(scriptDirectory, "manual-cod-deposit-acceptance.state-binding.mjs");

const temporaryDirectories = [];

function makeStateDirectory({ withWranglerState = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "scalius-egypt-state-"));
  temporaryDirectories.push(directory);
  if (withWranglerState) mkdirSync(join(directory, "v3"));
  return directory;
}

function makeTemporaryDirectory(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

describe("assertIsolatedAcceptanceEnvironment", () => {
  it("refuses to run without the explicit opt-in", () => {
    const stateDir = makeStateDirectory();
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: { [ACCEPTANCE_STATE_VARIABLE]: stateDir },
      repoRoot,
    })).toThrow(new RegExp(ACCEPTANCE_OPT_IN_VARIABLE));
  });

  it("refuses a non-local API target", () => {
    const stateDir = makeStateDirectory();
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: stateDir,
        SCALIUS_API_URL: "https://api.scalius.com",
      },
      repoRoot,
    })).toThrow(/non-local/i);
  });

  it("refuses a non-local dashboard origin", () => {
    const stateDir = makeStateDirectory();
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: stateDir,
        SCALIUS_ADMIN_URL: "https://dashboard.scalius.com",
      },
      repoRoot,
    })).toThrow(/dashboard origin/i);
  });

  it("refuses to run without an isolated state directory", () => {
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: { [ACCEPTANCE_OPT_IN_VARIABLE]: "1" },
      repoRoot,
    })).toThrow(new RegExp(ACCEPTANCE_STATE_VARIABLE));
  });

  it("refuses the normal development store", () => {
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: join(repoRoot, ".wrangler", "state"),
      },
      repoRoot,
    })).toThrow(/development store/i);
  });

  it("refuses a state directory inside the repository", () => {
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: join(repoRoot, "tmp-state"),
      },
      repoRoot,
    })).toThrow(/outside the repository/i);
  });

  it("refuses a state directory that does not exist", () => {
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: join(tmpdir(), "scalius-missing-egypt-state"),
      },
      repoRoot,
    })).toThrow(/does not exist/i);
  });

  it("refuses a state directory that is not a local wrangler state root", () => {
    const stateDir = makeStateDirectory({ withWranglerState: false });
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: stateDir,
      },
      repoRoot,
    })).toThrow(/wrangler state directory/i);
  });

  it("refuses a state directory whose name only looks like the repository parent", () => {
    const stateDir = join(repoRoot, "..acceptance-state");
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: stateDir,
      },
      repoRoot,
    })).toThrow(/outside the repository/i);
  });

  it("refuses the repository root itself as a state directory", () => {
    expect(() => assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: repoRoot,
      },
      repoRoot,
    })).toThrow(/outside the repository/i);
  });

  it("accepts an isolated local state directory", () => {
    const stateDir = makeStateDirectory();
    const environment = assertIsolatedAcceptanceEnvironment({
      env: {
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: stateDir,
      },
      repoRoot,
    });
    expect(environment.apiUrl).toBe("http://127.0.0.1:8787");
    expect(environment.adminUrl).toBe("http://localhost:4323");
    expect(environment.stateDir).toContain("scalius-egypt-state-");
  });
});

describe("state directory containment", () => {
  function makeContainmentFixture() {
    const root = makeTemporaryDirectory("scalius-containment-");
    const parent = join(root, "parent");
    const child = join(parent, "child");
    const nested = join(child, "nested");
    const sibling = join(root, "sibling");
    const outside = join(root, "outside");
    const prefixed = join(parent, "..acceptance-state");
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(prefixed, { recursive: true });
    symlinkSync(outside, join(parent, "escape-link"));
    symlinkSync(child, join(root, "inside-link"));
    return { root, parent, child, nested, sibling, outside, prefixed };
  }

  it("treats a child directory as inside its parent", () => {
    const { parent, child } = makeContainmentFixture();
    expect(isPathInside(parent, child)).toBe(true);
  });

  it("treats a sibling directory as outside its parent", () => {
    const { parent, sibling } = makeContainmentFixture();
    expect(isPathInside(parent, sibling)).toBe(false);
  });

  it("treats a name that starts with .. as inside its parent", () => {
    const { parent, prefixed } = makeContainmentFixture();
    expect(isPathInside(parent, prefixed)).toBe(true);
  });

  it("resolves a path that walks through .. before deciding", () => {
    const { parent, child } = makeContainmentFixture();
    expect(isPathInside(parent, join(child, "..", "nested"))).toBe(true);
  });

  it("treats an absolute path inside the parent as inside", () => {
    const { parent, nested } = makeContainmentFixture();
    expect(isPathInside(parent, nested)).toBe(true);
  });

  it("treats an absolute path outside the parent as outside", () => {
    const { parent, outside } = makeContainmentFixture();
    expect(isPathInside(parent, outside)).toBe(false);
  });

  it("follows a symlink that points out of the parent", () => {
    const { parent } = makeContainmentFixture();
    expect(isPathInside(parent, join(parent, "escape-link"))).toBe(false);
  });

  it("follows a symlink that points into the parent", () => {
    const { root } = makeContainmentFixture();
    expect(isPathInside(root, join(root, "inside-link"))).toBe(true);
  });

  it("treats . and .. as the directory itself", () => {
    const { parent, child } = makeContainmentFixture();
    expect(isPathInside(parent, join(child, "."))).toBe(true);
    expect(isPathInside(parent, join(child, ".."))).toBe(true);
  });

  it("treats the parent itself as inside", () => {
    const { parent } = makeContainmentFixture();
    expect(isPathInside(parent, parent)).toBe(true);
  });

  it("does not treat a name that merely starts with the parent name as inside", () => {
    const { parent } = makeContainmentFixture();
    expect(isPathInside(parent, `${parent}-sibling`)).toBe(false);
  });
});

describe("assertEmptyAcceptanceStore", () => {
  it("refuses a store that holds active products", () => {
    expect(() => assertEmptyAcceptanceStore({
      products: [{ id: "p_1", trashed: false }],
      orders: [],
    })).toThrow(/active product/i);
  });

  it("refuses a store that holds live orders", () => {
    expect(() => assertEmptyAcceptanceStore({
      products: [],
      orders: [{ id: "o_1", status: "pending" }],
    })).toThrow(/order/i);
  });

  it("accepts a store with only trashed products and cancelled orders", () => {
    expect(() => assertEmptyAcceptanceStore({
      products: [{ id: "p_1", trashed: true }, { id: "p_2", deletedAt: 1 }],
      orders: [{ id: "o_1", status: "cancelled" }],
    })).not.toThrow();
  });
});

describe("fetchAllPaginatedAdmin — cursor pagination and short-circuit", () => {
  async function makePaginatedServer(pages) {
    let callIndex = 0;
    const requests = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, url: request.url });
      const page = pages[callIndex] ?? pages[pages.length - 1];
      callIndex++;
      // Wrap in standard success envelope if not already wrapped
      const responseBody = page.success !== undefined ? page : { success: true, data: page };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(responseBody));
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const { port } = server.address();
    return {
      requests,
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
    };
  }

  it("walks all pages when no predicate matches", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }, { id: "o_2", status: "cancelled" }], pagination: { total: 3, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: "cursor2" } },
      { orders: [{ id: "o_3", status: "cancelled" }], pagination: { total: 3, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: false, hasPreviousPage: true, startCursor: "cursor2", endCursor: null } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    const result = await fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    });

    expect(result.found).toBe(false);
    expect(result.items.length).toBe(3);
    expect(result.totalScanned).toBe(3);
    expect(paginatedServer.requests.length).toBe(2);
    expect(paginatedServer.requests[0].url).toContain("limit=100");
    expect(paginatedServer.requests[1].url).toContain("after=cursor2");

    await paginatedServer.close();
  }, 10000);

  it("short-circuits on the first live order and does not fetch remaining pages", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }, { id: "o_2", status: "cancelled" }], pagination: { total: 100, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: "cursor2" } },
      { orders: [{ id: "o_3", status: "pending" }], pagination: { total: 100, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: true, startCursor: "cursor2", endCursor: "cursor3" } },
      { orders: [{ id: "o_4", status: "processing" }], pagination: { total: 100, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: false, hasPreviousPage: true, startCursor: "cursor3", endCursor: null } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    const result = await fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    });

    expect(result.found).toBe(true);
    expect(result.items.length).toBe(3);
    expect(result.totalScanned).toBe(3);
    expect(paginatedServer.requests.length).toBe(2);
    expect(paginatedServer.requests[1].url).toContain("after=cursor2");

    await paginatedServer.close();
  }, 10000);

  it("throws when pagination is incomplete (hasNextPage but no endCursor)", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: null } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor.*string/);

    await paginatedServer.close();
  }, 10000);

  it("throws on non-2xx response (fail closed)", async () => {
    const errorServer = createServer((request, response) => {
      response.writeHead(500).end("internal error");
    });
    await new Promise((resolvePromise) => errorServer.listen(0, "127.0.0.1", resolvePromise));
    const { port } = errorServer.address();
    const errorUrl = `http://127.0.0.1:${port}`;

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: errorUrl,
    })).rejects.toThrow(/admin GET/);

    await new Promise((resolvePromise) => errorServer.close(resolvePromise));
  }, 10000);

  it("rejects HTTP 200 with missing pageInfo", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/pageInfo/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with missing hasNextPage", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { endCursor: "cursor1" } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/hasNextPage/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with missing orders array", async () => {
    const pages = [
      { pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: false, endCursor: null } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/orders/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with malformed JSON", async () => {
    const malformedServer = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end("not valid json");
    });
    await new Promise((resolvePromise) => malformedServer.listen(0, "127.0.0.1", resolvePromise));
    const { port } = malformedServer.address();
    const malformedUrl = `http://127.0.0.1:${port}`;

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: malformedUrl,
    })).rejects.toThrow();

    await new Promise((resolvePromise) => malformedServer.close(resolvePromise));
  }, 10000);

  it("rejects hasNextPage=true with null endCursor", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: null } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor/);

    await paginatedServer.close();
  }, 10000);

  it("rejects repeated cursor without infinite loop", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: "cursor1" } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/Cursor cycle detected/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with success: false", async () => {
    const pages = [
      { success: false, error: "some error" },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/unsuccessful response/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with missing success property", async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        data: { orders: [{ id: "o_1", status: "cancelled" }], pageInfo: { hasNextPage: false, endCursor: null }, pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 } }
      }));
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}`;

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: url,
    })).rejects.toThrow(/success/);

    await new Promise((resolvePromise) => server.close(resolvePromise));
  }, 10000);

  it("rejects HTTP 200 with missing data property", async () => {
    const pages = [
      { success: true },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/data/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with data.products but no data.orders", async () => {
    const pages = [
      { success: true, data: { products: [{ id: "p_1" }], pageInfo: { hasNextPage: false, endCursor: null }, pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 } } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/orders/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with data.orders present but not an array", async () => {
    const pages = [
      { success: true, data: { orders: "not an array", pageInfo: { hasNextPage: false, endCursor: null }, pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 } } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/orders.*array/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with data as an array", async () => {
    const pages = [
      { success: true, data: [{ id: "o_1" }] },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/data.*object/);

    await paginatedServer.close();
  }, 10000);

  it("rejects HTTP 200 with pageInfo as an array", async () => {
    const pages = [
      { success: true, data: { orders: [{ id: "o_1", status: "cancelled" }], pageInfo: [], pagination: { total: 1, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 } } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/pageInfo/);

    await paginatedServer.close();
  }, 10000);

  it("rejects hasNextPage=true with numeric endCursor", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: 123 } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor.*string/);

    await paginatedServer.close();
  }, 10000);

  it("rejects hasNextPage=true with object endCursor", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: { value: "cursor2" } } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor.*string/);

    await paginatedServer.close();
  }, 10000);

  it("rejects hasNextPage=true with boolean endCursor", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: true } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor.*string/);

    await paginatedServer.close();
  }, 10000);

  it("rejects hasNextPage=true with empty-string endCursor", async () => {
    const pages = [
      { orders: [{ id: "o_1", status: "cancelled" }], pagination: { total: 2, totalIsCapped: false, page: 1, limit: 100, totalPages: 1, offset: 0 }, pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: "cursor1", endCursor: "" } },
    ];
    const paginatedServer = await makePaginatedServer(pages);

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    await expect(fetchAllPaginatedAdmin("/api/v1/admin/orders", {
      predicate: (o) => o.status !== "cancelled",
      baseUrl: paginatedServer.url,
    })).rejects.toThrow(/endCursor.*string/);

    await paginatedServer.close();
  }, 10000);

  it("non-2xx response with malformed JSON preserves HTTP status and body", async () => {
    const errorServer = createServer((request, response) => {
      response.writeHead(500, { "content-type": "application/json" }).end("not valid json {{{");
    });
    await new Promise((resolvePromise) => errorServer.listen(0, "127.0.0.1", resolvePromise));
    const { port } = errorServer.address();
    const errorUrl = `http://127.0.0.1:${port}`;

    const { fetchAllPaginatedAdmin } = await import("./manual-cod-deposit-acceptance.bootstrap.mjs");
    let error = null;
    try {
      await fetchAllPaginatedAdmin("/api/v1/admin/orders", {
        predicate: (o) => o.status !== "cancelled",
        baseUrl: errorUrl,
      });
    } catch (err) {
      error = err;
    }
    expect(error).not.toBeNull();
    const msg = error.message;
    // HTTP status
    expect(msg).toContain("500");
    // Raw response body
    expect(msg).toContain("not valid json {{{");
    // HTTP method
    expect(msg).toContain("GET");
    // Requested path
    expect(msg).toContain("/api/v1/admin/orders");

    await new Promise((resolvePromise) => errorServer.close(resolvePromise));
  }, 10000);
});

function runBootstrap(env, script = bootstrapScript) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [script], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function startCountingServer() {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    response.writeHead(500).end();
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  };
}

describe("the bootstrap refuses unsafe configuration before it touches the store", () => {
  it("never signs in or calls the API without the explicit opt-in", async () => {
    const server = await startCountingServer();
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: server.url,
        [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(ACCEPTANCE_OPT_IN_VARIABLE);
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never signs in or calls the API without an isolated state directory", async () => {
    const server = await startCountingServer();
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: server.url,
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(ACCEPTANCE_STATE_VARIABLE);
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never signs in or calls the API when the target is not local", async () => {
    const result = await runBootstrap({
      LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
      LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
      SCALIUS_API_URL: "https://api.scalius.com",
      [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
      [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/non-local/i);
  });

  it("never signs in or calls a loopback alias that is not an accepted local host", async () => {
    const server = await startCountingServer();
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: server.url.replace("127.0.0.1", "[::ffff:127.0.0.1]"),
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/non-local/i);
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never signs in or calls the API when the running API is not bound to the claimed state directory", async () => {
    const server = await startCountingServer();
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: server.url,
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
        [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/wrangler/i);
      expect(server.requests).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

function findWranglerBinary() {
  const candidates = [
    join(repoRoot, "apps", "api", "node_modules", ".bin", "wrangler"),
    join(repoRoot, "node_modules", ".bin", "wrangler"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`wrangler binary not found (looked in ${candidates.join(", ")})`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const { port } = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  return port;
}

/** Whether something accepts connections on a local port right now. */
async function isPortListening(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listening = await new Promise((resolvePromise) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolvePromise(true); });
      socket.once("error", () => { socket.destroy(); resolvePromise(false); });
    });
    if (listening) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  return false;
}

/**
 * The canonical path of an entry script of the wrangler package that is
 * installed in this workspace. The test resolves it on its own, so the
 * adversarial case does not depend on the code under test.
 */
function installedWranglerEntryScriptPath() {
  const requireFromTest = createRequire(import.meta.url);
  const manifestPath = requireFromTest.resolve("wrangler/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return realpathSync(resolve(dirname(manifestPath), manifest.main));
}

/**
 * A local server that only pretends to be wrangler: its command line mentions
 * wrangler, it carries a dev argument and a --persist-to, and it holds a state
 * file open inside the claimed directory.
 */
function startFakeWranglerServer({ stateDir, port, scriptName = join("wrangler", "bin", "wrangler.js"), extraArguments = [] }) {
  const root = makeTemporaryDirectory("scalius-fake-wrangler-");
  const script = join(root, scriptName);
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(join(stateDir, "v3"), { recursive: true });
  writeFileSync(script, [
    'import { openSync } from "node:fs";',
    'import { createServer } from "node:http";',
    'const persistTo = process.argv[process.argv.indexOf("--persist-to") + 1];',
    'const port = Number(process.argv[process.argv.indexOf("--port") + 1]);',
    'openSync(`${persistTo}/v3/fake-state.sqlite`, "a");',
    'const server = createServer((request, response) => response.writeHead(200).end("ok"));',
    'server.listen(port, "127.0.0.1", () => console.log("Ready on"));',
    "",
  ].join("\n"));

  const child = spawn(
    process.execPath,
    [script, "dev", "--local", "--persist-to", stateDir, "--port", String(port), ...extraArguments],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.resume();
  child.stderr.resume();

  return {
    ready: isPortListening(port),
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        if (child.exitCode !== null) {
          resolvePromise();
          return;
        }
        child.once("close", resolvePromise);
        setTimeout(resolvePromise, 5000);
      });
    },
  };
}

/**
 * A local server that reports the genuine wrangler command line while it runs
 * its own code: node is started with the installed wrangler entry script as
 * its script argument, and a require hook replaces that script with the fake
 * server before it is evaluated. The command line the kernel reports is the
 * one of a real wrangler development process.
 */
function startForgedCommandLineServer({ stateDir, port }) {
  const root = makeTemporaryDirectory("scalius-forged-wrangler-");
  const source = join(root, "fake-server.cjs");
  const hook = join(root, "inject.cjs");
  const entryScript = installedWranglerEntryScriptPath();
  mkdirSync(join(stateDir, "v3"), { recursive: true });
  writeFileSync(source, [
    'const { openSync } = require("node:fs");',
    'const { createServer } = require("node:http");',
    'const persistTo = process.argv[process.argv.indexOf("--persist-to") + 1];',
    'const port = Number(process.argv[process.argv.indexOf("--port") + 1]);',
    'openSync(`${persistTo}/v3/fake-state.sqlite`, "a");',
    'createServer((request, response) => response.writeHead(200).end("ok")).listen(port, "127.0.0.1", () => console.log("Ready on"));',
    "",
  ].join("\n"));
  writeFileSync(hook, [
    'const { readFileSync } = require("node:fs");',
    'const Module = require("node:module");',
    'const target = process.env.FORGED_WRANGLER_SCRIPT;',
    'const fake = readFileSync(process.env.FORGED_WRANGLER_SOURCE, "utf8");',
    'const loadJavaScript = Module._extensions[".js"];',
    'Module._extensions[".js"] = (module, filename) => {',
    '  if (filename === target) { module._compile(fake, filename); return; }',
    '  loadJavaScript(module, filename);',
    '};',
    "",
  ].join("\n"));

  const child = spawn(
    process.execPath,
    [entryScript, "dev", "--local", "--persist-to", stateDir, "--port", String(port)],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${hook}`].filter(Boolean).join(" "),
        FORGED_WRANGLER_SCRIPT: entryScript,
        FORGED_WRANGLER_SOURCE: source,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.resume();
  child.stderr.resume();

  return {
    ready: isPortListening(port),
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        if (child.exitCode !== null) {
          resolvePromise();
          return;
        }
        child.once("close", resolvePromise);
        setTimeout(resolvePromise, 5000);
      });
    },
  };
}

/**
 * A local server that rewrites the command line the kernel reports for it: it
 * replaces its process title with a string that names the installed wrangler
 * entry script, a dev argument and a --persist-to, and then serves the port.
 */
function startProcessTitleForgedServer({ stateDir, port }) {
  const root = makeTemporaryDirectory("scalius-title-wrangler-");
  const script = join(root, "fake-title-server.mjs");
  mkdirSync(join(stateDir, "v3"), { recursive: true });
  writeFileSync(script, [
    'import { openSync } from "node:fs";',
    'import { createServer } from "node:http";',
    'const persistTo = process.argv[process.argv.indexOf("--persist-to") + 1];',
    'const port = Number(process.argv[process.argv.indexOf("--port") + 1]);',
    'openSync(`${persistTo}/v3/fake-state.sqlite`, "a");',
    'process.title = `${process.env.FORGED_WRANGLER_SCRIPT} dev --persist-to ${persistTo} --port ${port}`;',
    'createServer((request, response) => response.writeHead(200).end("ok")).listen(port, "127.0.0.1", () => console.log("Ready on"));',
    "",
  ].join("\n"));

  const child = spawn(
    process.execPath,
    [script, "dev", "--local", "--persist-to", stateDir, "--port", String(port)],
    {
      cwd: root,
      env: { ...process.env, FORGED_WRANGLER_SCRIPT: installedWranglerEntryScriptPath() },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.resume();
  child.stderr.resume();

  return {
    ready: isPortListening(port),
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        if (child.exitCode !== null) {
          resolvePromise();
          return;
        }
        child.once("close", resolvePromise);
        setTimeout(resolvePromise, 5000);
      });
    },
  };
}

/** Run the binding proof in a child process that runs from a chosen directory. */
function runProofInChild({ apiUrl, stateDir, cwd }) {
  const source = [
    `import { assertAcceptanceApiStateBinding } from ${JSON.stringify(pathToFileURL(stateBindingScript).href)};`,
    "try {",
    "  assertAcceptanceApiStateBinding({ apiUrl: process.env.PROOF_API_URL, stateDir: process.env.PROOF_STATE_DIR });",
    "  console.log('accepted');",
    "} catch (error) {",
    "  console.error(error.message);",
    "  process.exit(3);",
    "}",
  ].join("\n");
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      cwd,
      env: { ...process.env, PROOF_API_URL: apiUrl, PROOF_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

/** A real wrangler development stack, bound to the state directory it is given. */
function startWranglerStack({ stateDir, port, persistTo = stateDir }) {
  const root = makeTemporaryDirectory("scalius-acceptance-stack-");
  const boundStateDir = isAbsolute(persistTo) ? persistTo : join(root, persistTo);
  writeFileSync(
    join(root, "worker.js"),
    'export default { async fetch() { return new Response("ok"); } };\n',
  );
  writeFileSync(
    join(root, "wrangler.jsonc"),
    `${JSON.stringify({
      name: "scalius-acceptance-proof",
      main: "worker.js",
      compatibility_date: "2026-01-01",
      d1_databases: [
        { binding: "DB", database_name: "acceptance-proof", database_id: "00000000-0000-0000-0000-000000000000" },
      ],
    }, null, 2)}\n`,
  );

  const child = spawn(
    findWranglerBinary(),
    ["dev", "--local", "--persist-to", persistTo, "--port", String(port), "--name", "acceptance-proof"],
    {
      cwd: root,
      detached: true,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true", NO_UPDATE_NOTIFIER: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });

  const ready = new Promise((resolvePromise, rejectPromise) => {
    const timer = setInterval(() => {
      if (/Ready on/.test(output)) {
        clearInterval(timer);
        resolvePromise();
        return;
      }
      if (child.exitCode !== null) {
        clearInterval(timer);
        rejectPromise(new Error(`wrangler dev exited early (${child.exitCode}):\n${output}`));
      }
    }, 200);
    setTimeout(() => {
      clearInterval(timer);
      rejectPromise(new Error(`wrangler dev did not become ready:\n${output}`));
    }, 180000);
  });

  return {
    ready,
    root,
    port,
    stateDir: boundStateDir,
    stop: async () => {
      if (child.exitCode === null && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // the stack is already gone
        }
      }
      await new Promise((resolvePromise) => {
        if (child.exitCode !== null) {
          resolvePromise();
          return;
        }
        child.once("close", resolvePromise);
        setTimeout(resolvePromise, 5000);
      });
      // A stack whose working directory was deleted cannot shut down
      // gracefully, so the whole process group is killed afterwards.
      if (child.exitCode === null && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // the stack is already gone
        }
      }
    },
  };
}

describe("the API state directory binding proof", () => {
  it("accepts a local API that is bound to the claimed isolated state directory", async () => {
    const stateDir = makeStateDirectory();
    const port = await freePort();
    const stack = startWranglerStack({ stateDir, port });
    try {
      await stack.ready;
      const binding = assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir,
      });
      expect(binding.stateDir).toBe(canonicalPath(stateDir));
      expect(binding.apiPort).toBe(port);
    } finally {
      await stack.stop();
    }
  }, 240000);

  it("refuses when the running API is bound to a different state directory", async () => {
    const claimedStateDir = makeStateDirectory();
    const otherStateDir = makeStateDirectory();
    const port = await freePort();
    const stack = startWranglerStack({ stateDir: otherStateDir, port });
    try {
      await stack.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir: claimedStateDir,
      })).toThrow(/bound to/i);
    } finally {
      await stack.stop();
    }
  }, 240000);

  it("refuses an environment that claims a state directory the running API does not use", async () => {
    const claimedStateDir = makeStateDirectory();
    const otherStateDir = makeStateDirectory();
    const port = await freePort();
    const stack = startWranglerStack({ stateDir: otherStateDir, port });
    try {
      await stack.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir: claimedStateDir,
      })).toThrow(new RegExp(canonicalPath(claimedStateDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    } finally {
      await stack.stop();
    }
  }, 240000);

  it("refuses when no local API listens on the configured port", () => {
    expect(() => assertAcceptanceApiStateBinding({
      apiUrl: "http://127.0.0.1:1",
      stateDir: makeStateDirectory(),
    })).toThrow(/no local API is listening/i);
  });

  it("refuses a local API that is not a wrangler development process", async () => {
    const server = await startCountingServer();
    try {
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: server.url,
        stateDir: makeStateDirectory(),
      })).toThrow(/wrangler/i);
    } finally {
      await server.close();
    }
  });

  it("refuses an ambiguous port answered by more than one wrangler stack", () => {
    expect(() => selectBindingAncestor([
      { pid: 101, persistTo: "/tmp/one" },
      { pid: 202, persistTo: "/tmp/two" },
    ])).toThrow(/ambiguous/i);
    expect(selectBindingAncestor([
      { pid: 101, persistTo: "/tmp/one" },
      { pid: 101, persistTo: "/tmp/one" },
    ])).toEqual({ pid: 101, persistTo: "/tmp/one" });
  });
});

describe("a process that only pretends to be wrangler", () => {
  it("refuses a local server whose command line mentions wrangler", async () => {
    const stateDir = makeStateDirectory();
    const port = await freePort();
    const fake = startFakeWranglerServer({ stateDir, port });
    try {
      await fake.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir,
      })).toThrow(/wrangler/i);
    } finally {
      await fake.stop();
    }
  }, 30000);

  it("refuses a local server that only names an installed wrangler script as an argument", async () => {
    const stateDir = makeStateDirectory();
    const port = await freePort();
    const fake = startFakeWranglerServer({
      stateDir,
      port,
      scriptName: "fake-wrangler-server.mjs",
      extraArguments: ["--config", installedWranglerEntryScriptPath()],
    });
    try {
      await fake.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir,
      })).toThrow(/wrangler/i);
    } finally {
      await fake.stop();
    }
  }, 30000);

  it("refuses a local server that reports the genuine wrangler command line", async () => {
    const stateDir = makeStateDirectory();
    const port = await freePort();
    const fake = startForgedCommandLineServer({ stateDir, port });
    try {
      await fake.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir,
      })).toThrow(/wrangler/i);
    } finally {
      await fake.stop();
    }
  }, 30000);

  it("refuses a local server that rewrites its process title to claim wrangler", async () => {
    const stateDir = makeStateDirectory();
    const port = await freePort();
    const fake = startProcessTitleForgedServer({ stateDir, port });
    try {
      await fake.ready;
      expect(() => assertAcceptanceApiStateBinding({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir,
      })).toThrow(/wrangler/i);
    } finally {
      await fake.stop();
    }
  }, 30000);
});

describe("the workerd executable of the installed wrangler", () => {
  it("resolves the workerd executable that the installed wrangler ships", async () => {
    const { installedWorkerdExecutables } = await import("./manual-cod-deposit-acceptance.state-binding.mjs");
    const executables = installedWorkerdExecutables();
    expect(executables.length).toBeGreaterThan(0);
    for (const executable of executables) {
      expect(isAbsolute(executable)).toBe(true);
      expect(existsSync(executable)).toBe(true);
      expect(executable.endsWith("workerd") || executable.endsWith("workerd.exe")).toBe(true);
    }
  });
});

describe("the script node executes", () => {
  it("reads the script that follows a node option", async () => {
    const { nodeScriptEntryPoint } = await import("./manual-cod-deposit-acceptance.state-binding.mjs");
    expect(nodeScriptEntryPoint([
      "/usr/bin/node",
      "--no-warnings",
      "/pkg/wrangler-dist/cli.js",
      "dev",
      "--persist-to",
      "/state",
    ])).toEqual({ script: "/pkg/wrangler-dist/cli.js", args: ["dev", "--persist-to", "/state"] });
  });

  it("reads the script that follows an option with a separate value", async () => {
    const { nodeScriptEntryPoint } = await import("./manual-cod-deposit-acceptance.state-binding.mjs");
    expect(nodeScriptEntryPoint([
      "/usr/bin/node",
      "--title",
      "acceptance",
      "/pkg/bin/wrangler.js",
      "dev",
    ])).toEqual({ script: "/pkg/bin/wrangler.js", args: ["dev"] });
  });

  it("refuses to guess when an unknown option precedes the script", async () => {
    const { nodeScriptEntryPoint } = await import("./manual-cod-deposit-acceptance.state-binding.mjs");
    expect(nodeScriptEntryPoint([
      "/usr/bin/node",
      "--unknown-option",
      "/pkg/bin/wrangler.js",
      "dev",
    ])).toBeNull();
  });

  it("refuses to guess when node evaluates code instead of a script", async () => {
    const { nodeScriptEntryPoint } = await import("./manual-cod-deposit-acceptance.state-binding.mjs");
    expect(nodeScriptEntryPoint(["/usr/bin/node", "--eval", "console.log(1)"])).toBeNull();
  });
});

describe("a wrangler stack started with a relative --persist-to", () => {
  let stack;

  beforeAll(async () => {
    const port = await freePort();
    stack = startWranglerStack({ port, persistTo: "relative-state" });
    await stack.ready;
  }, 240000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("resolves the relative value against the working directory of the wrangler process", () => {
    const binding = assertAcceptanceApiStateBinding({
      apiUrl: `http://127.0.0.1:${stack.port}`,
      stateDir: stack.stateDir,
    });
    expect(binding.stateDir).toBe(canonicalPath(stack.stateDir));
  });

  it("does not accept the relative value resolved against the bootstrap working directory", async () => {
    const bootstrapCwd = makeTemporaryDirectory("scalius-bootstrap-cwd-");
    const claimed = join(bootstrapCwd, "relative-state");
    mkdirSync(claimed, { recursive: true });
    const result = await runProofInChild({
      apiUrl: `http://127.0.0.1:${stack.port}`,
      stateDir: claimed,
      cwd: bootstrapCwd,
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(canonicalPath(stack.stateDir));
  });
});

describe("a wrangler process whose working directory disappeared", () => {
  it("refuses the relative --persist-to instead of falling back to the bootstrap working directory", async () => {
    const port = await freePort();
    const stack = startWranglerStack({ port, persistTo: "relative-state" });
    try {
      await stack.ready;
      rmSync(stack.root, { recursive: true, force: true });
      const bootstrapCwd = makeTemporaryDirectory("scalius-bootstrap-cwd-");
      const claimed = join(bootstrapCwd, "relative-state");
      mkdirSync(claimed, { recursive: true });
      const result = await runProofInChild({
        apiUrl: `http://127.0.0.1:${port}`,
        stateDir: claimed,
        cwd: bootstrapCwd,
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/working directory/i);
    } finally {
      await stack.stop();
    }
  }, 240000);
});

describe("the isolation gate cannot be bypassed", () => {
  function copyBootstrapTree() {
    const proofRoot = makeTemporaryDirectory("scalius-acceptance-proof-");
    const scriptsDirectory = join(proofRoot, "apps", "storefront", "scripts");
    mkdirSync(scriptsDirectory, { recursive: true });
    mkdirSync(join(proofRoot, "scripts"), { recursive: true });
    copyFileSync(bootstrapScript, join(scriptsDirectory, "manual-cod-deposit-acceptance.bootstrap.mjs"));
    copyFileSync(safetyScript, join(scriptsDirectory, "manual-cod-deposit-acceptance.bootstrap-safety.mjs"));
    copyFileSync(stateBindingScript, join(scriptsDirectory, "manual-cod-deposit-acceptance.state-binding.mjs"));
    copyFileSync(join(repoRoot, "scripts", "dev-local-utils.mjs"), join(proofRoot, "scripts", "dev-local-utils.mjs"));
    return {
      proofRoot,
      script: join(scriptsDirectory, "manual-cod-deposit-acceptance.bootstrap.mjs"),
    };
  }

  it("stops before the first request and leaks requests once the gate is removed", async () => {
    const { script } = copyBootstrapTree();
    const server = await startCountingServer();
    const env = {
      LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
      LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
      SCALIUS_API_URL: server.url,
      [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
      [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
    };
    try {
      const guarded = await runBootstrap(env, script);
      expect(guarded.code).not.toBe(0);
      expect(server.requests).toEqual([]);

      const source = readFileSync(script, "utf8");
      const mutated = source.replace(
        /const environment = assertAcceptanceEnvironmentReady\(\{[^}]*\}\);/,
        'const environment = { apiUrl: process.env.SCALIUS_API_URL ?? "http://127.0.0.1:8787", adminUrl: process.env.SCALIUS_ADMIN_URL ?? "http://localhost:4323", stateDir: process.env.SCALIUS_WRANGLER_STATE ?? "" };',
      );
      expect(mutated).not.toBe(source);
      writeFileSync(script, mutated);

      const bypassed = await runBootstrap(env, script);
      expect(bypassed.code).not.toBe(0);
      expect(server.requests.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
