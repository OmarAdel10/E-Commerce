import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ADMIN_SETUP_TOKEN_HEADER } from "../packages/shared/src/setup-token.ts";
import { deriveRuntimeSecret, RUNTIME_SECRET_PURPOSES } from "../packages/shared/src/runtime-secrets.ts";
import { getLocalAdminSetupHeaders } from "./dev-local-utils.mjs";

// Non-production fixtures. Both are at least MASTER_SECRET_MIN_LENGTH (32)
// characters and are not placeholder values, so isUsableMasterSecret accepts
// them. They are only ever used to derive a throwaway test token.
const ENV_SECRET = "test-local-master-secret-0123456789abcdef0123456789";
const FILE_SECRET = "file-local-master-secret-0123456789abcdef0123456789";

const tempDirs = [];

function makeApiDir(devVarsContent) {
  const dir = mkdtempSync(join(tmpdir(), "scalius-dev-local-utils-"));
  tempDirs.push(dir);
  if (devVarsContent !== null) {
    writeFileSync(join(dir, ".dev.vars"), devVarsContent);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function expectedToken(secret) {
  return deriveRuntimeSecret(secret.trim(), RUNTIME_SECRET_PURPOSES.ADMIN_SETUP_TOKEN);
}

describe("getLocalAdminSetupHeaders", () => {
  it("derives the setup token from SCALIUS_SECRET in the environment", async () => {
    const headers = await getLocalAdminSetupHeaders({ env: { SCALIUS_SECRET: ENV_SECRET } });
    expect(headers).toEqual({
      [ADMIN_SETUP_TOKEN_HEADER]: await expectedToken(ENV_SECRET),
    });
  });

  it("falls back to apps/api/.dev.vars when the environment is unset", async () => {
    const apiDir = makeApiDir(`SCALIUS_SECRET=${FILE_SECRET}\n`);
    const headers = await getLocalAdminSetupHeaders({ apiDir, env: {} });
    expect(headers).toEqual({
      [ADMIN_SETUP_TOKEN_HEADER]: await expectedToken(FILE_SECRET),
    });
  });

  it("prefers the environment over .dev.vars when both are set", async () => {
    const apiDir = makeApiDir(`SCALIUS_SECRET=${FILE_SECRET}\n`);
    const headers = await getLocalAdminSetupHeaders({
      apiDir,
      env: { SCALIUS_SECRET: ENV_SECRET },
    });
    expect(headers).toEqual({
      [ADMIN_SETUP_TOKEN_HEADER]: await expectedToken(ENV_SECRET),
    });
  });

  it("fails closed when no usable master secret exists", async () => {
    await expect(getLocalAdminSetupHeaders({ env: {} })).rejects.toThrow(
      /SCALIUS_SECRET is unavailable/,
    );
  });

  it("fails closed when the environment secret is whitespace-only", async () => {
    await expect(
      getLocalAdminSetupHeaders({ env: { SCALIUS_SECRET: "   " } }),
    ).rejects.toThrow(/SCALIUS_SECRET is unavailable/);
  });

  it("returns only the setup-token header and never logs the value", async () => {
    const logs = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => logs.push(args));
    try {
      const headers = await getLocalAdminSetupHeaders({ env: { SCALIUS_SECRET: ENV_SECRET } });
      expect(Object.keys(headers)).toEqual([ADMIN_SETUP_TOKEN_HEADER]);
      const token = headers[ADMIN_SETUP_TOKEN_HEADER];
      expect(typeof token).toBe("string");
      expect(token.length).toBeGreaterThan(0);
      const leaked = logs.some((entry) =>
        entry.some((arg) => typeof arg === "string" && arg.includes(token)),
      );
      expect(leaked).toBe(false);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});