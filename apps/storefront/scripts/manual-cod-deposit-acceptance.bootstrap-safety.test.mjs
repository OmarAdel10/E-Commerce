import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  ACCEPTANCE_OPT_IN_VARIABLE,
  ACCEPTANCE_STATE_VARIABLE,
  assertEmptyAcceptanceStore,
  assertIsolatedAcceptanceEnvironment,
} from "./manual-cod-deposit-acceptance.bootstrap-safety.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDirectory, "../../..");
const bootstrapScript = join(scriptDirectory, "manual-cod-deposit-acceptance.bootstrap.mjs");

const temporaryDirectories = [];

function makeStateDirectory({ withWranglerState = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "scalius-egypt-state-"));
  temporaryDirectories.push(directory);
  if (withWranglerState) mkdirSync(join(directory, "v3"));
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

function runBootstrap(env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [bootstrapScript], {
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

describe("the bootstrap refuses unsafe configuration before it touches the store", () => {
  it("never signs in or calls the API without the explicit opt-in", async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      response.writeHead(500).end();
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const port = server.address().port;
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: `http://127.0.0.1:${port}`,
        [ACCEPTANCE_STATE_VARIABLE]: makeStateDirectory(),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(ACCEPTANCE_OPT_IN_VARIABLE);
      expect(requests).toBe(0);
    } finally {
      await new Promise((resolvePromise) => server.close(resolvePromise));
    }
  });

  it("never signs in or calls the API without an isolated state directory", async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      response.writeHead(500).end();
    });
    await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const port = server.address().port;
    try {
      const result = await runBootstrap({
        LOCAL_ADMIN_EMAIL: "admin@local.scalius.test",
        LOCAL_ADMIN_PASSWORD: "ScaliusLocal123!",
        SCALIUS_API_URL: `http://127.0.0.1:${port}`,
        [ACCEPTANCE_OPT_IN_VARIABLE]: "1",
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(ACCEPTANCE_STATE_VARIABLE);
      expect(requests).toBe(0);
    } finally {
      await new Promise((resolvePromise) => server.close(resolvePromise));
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
});
