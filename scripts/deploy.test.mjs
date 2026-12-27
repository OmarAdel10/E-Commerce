import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertBootstrapDeploymentOptions, confirmRemoteDeployment } from "./deploy.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SENTINEL_D1_ID = "00000000-0000-0000-0000-000000000000";
const REAL_D1_ID = "88de3eb5-e2e0-4279-bbed-b6607b3e2bd6";
const SCRIPT_TIMEOUT_MS = 15_000;
const PACKAGE_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
const REAL_GENERATED_DEPLOY_CONFIG = join(REPO_ROOT, "apps", "api", "wrangler.deploy.gen.json");
const VALID_DEPLOYMENTS_JSON = JSON.stringify([
  {
    id: "fake-deployment",
    created_on: "2026-01-01T00:00:00Z",
    versions: [{ percentage: 100, version_id: "fake-version" }],
  },
]);

function apiConfig(name, { databaseId = SENTINEL_D1_ID, includeDatabaseId = true } = {}) {
  const d1 = {
    binding: "DB",
    database_name: "maven-commerce",
  };
  if (includeDatabaseId) d1.database_id = databaseId;
  return {
    name,
    main: "./src/worker.ts",
    compatibility_date: "2026-10-01",
    d1_databases: [d1],
    ratelimits: [
      { name: "RL_STRICT", namespace_id: "1", simple: { limit: 5, period: 60 } },
      { name: "RL_STANDARD", namespace_id: "2", simple: { limit: 60, period: 60 } },
    ],
  };
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function fileFingerprint(path) {
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

describe("deploy remote-mutation guard", () => {
  let workspace;
  let deployScript;
  let commandLog;
  let realWranglerMarker;
  let sentinelConfigPath;
  let workspaceGeneratedConfigPath;

  beforeAll(() => {
    const preferredTemp = "/mnt/ALL/LinuxDev/caches/.caches_mount/tmp/opencode";
    const tempBase = existsSync(preferredTemp) ? preferredTemp : tmpdir();
    workspace = mkdtempSync(join(tempBase, "maven-deploy-guard-"));

    // Copy the real scripts tree into the temporary project instead of
    // symlinking it. ESM resolves symlinked imports back to their realpath,
    // which previously let a test invocation write generated configs into the
    // real repository.
    cpSync(join(REPO_ROOT, "scripts"), join(workspace, "scripts"), {
      recursive: true,
      dereference: true,
    });
    mkdirSync(join(workspace, "packages", "shared", "src"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "packages", "shared", "src", "plan-limits.ts"),
      join(workspace, "packages", "shared", "src", "plan-limits.ts"),
    );
    cpSync(join(REPO_ROOT, "package.json"), join(workspace, "package.json"));
    if (existsSync(join(REPO_ROOT, "scalius.plugins.json"))) {
      cpSync(join(REPO_ROOT, "scalius.plugins.json"), join(workspace, "scalius.plugins.json"));
    }

    deployScript = join(workspace, "scripts", "deploy.mjs");

    const apiDir = join(workspace, "apps", "api");
    const storefrontDir = join(workspace, "apps", "storefront");
    mkdirSync(apiDir, { recursive: true });
    mkdirSync(join(storefrontDir, "src", "config"), { recursive: true });
    workspaceGeneratedConfigPath = join(apiDir, "wrangler.deploy.gen.json");

    sentinelConfigPath = join(apiDir, "wrangler.jsonc");
    writeJson(sentinelConfigPath, apiConfig("api"));
    writeJson(join(apiDir, "wrangler.local.jsonc"), apiConfig("api-local"));
    writeJson(join(apiDir, "custom-sentinel.jsonc"), apiConfig("api"));
    writeJson(join(apiDir, "custom-real.jsonc"), apiConfig("api", { databaseId: REAL_D1_ID }));
    writeJson(join(apiDir, "missing-d1-id.jsonc"), apiConfig("api", { includeDatabaseId: false }));
    writeJson(join(storefrontDir, "wrangler.jsonc"), {
      name: "maven",
      workers_dev: true,
      preview_urls: false,
    });
    writeFileSync(
      join(storefrontDir, "src", "config", "build-id.ts"),
      'export const BUILD_ID = "test-build-id";\n',
    );

    const binDir = join(workspace, "bin");
    mkdirSync(binDir);
    commandLog = join(workspace, "commands.log");
    realWranglerMarker = join(workspace, "real-wrangler.marker");
    const shim = `#!/bin/sh
{
  printf '%s' "$(basename "$0")"
  for arg in "$@"; do printf '\\t%s' "$arg"; done
  printf '\\n'
} >> "$DEPLOY_GUARD_COMMAND_LOG"
if [ "$(basename "$0")" = "pnpm" ] && [ "$1" = "exec" ] && [ "$2" = "wrangler" ] && [ "$3" = "deployments" ] && [ "$4" = "list" ]; then
  printf '%s\\n' "$DEPLOY_GUARD_DEPLOYMENTS_JSON"
fi
exit 0
`;
    for (const name of ["node", "pnpm"]) {
      const path = join(binDir, name);
      writeFileSync(path, shim);
      chmodSync(path, 0o755);
    }

    // If deploy.mjs ever tries to invoke a Wrangler executable directly instead
    // of through the fake pnpm shim, this trap records it and runDeploy fails.
    const wranglerTrap = `#!/bin/sh
printf 'wrangler\\t%s\\n' "$*" >> "$DEPLOY_GUARD_COMMAND_LOG"
printf 'direct wrangler executable was reached\\n' > "$DEPLOY_GUARD_REAL_WRANGLER_MARKER"
exit 99
`;
    const wranglerPath = join(binDir, "wrangler");
    writeFileSync(wranglerPath, wranglerTrap);
    chmodSync(wranglerPath, 0o755);
  });

  afterAll(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  function runDeploy(args, { deploymentsJson = "[]", input, env = {} } = {}) {
    rmSync(commandLog, { force: true });
    rmSync(realWranglerMarker, { force: true });
    const binDir = join(workspace, "bin");
    const result = spawnSync(process.execPath, [deployScript, ...args], {
      cwd: workspace,
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH || ""}`,
        SCALIUS_PNPM_BIN: join(binDir, "pnpm"),
        SCALIUS_PLAN: "",
        SCALIUS_PLUGIN_SANDBOX: "",
        SCALIUS_API_URL: "",
        SCALIUS_STOREFRONT_URL: "",
        MAVEN_API_URL: "",
        MAVEN_STOREFRONT_URL: "",
        MAVEN_PLAN: "",
        MAVEN_PLUGIN_SANDBOX: "",
        SCALIUS_WRANGLER_STATE: join(workspace, ".wrangler-state"),
        DEPLOY_GUARD_COMMAND_LOG: commandLog,
        DEPLOY_GUARD_DEPLOYMENTS_JSON: deploymentsJson,
        DEPLOY_GUARD_REAL_WRANGLER_MARKER: realWranglerMarker,
        SCALIUS_DEPLOY_CONFIRM_TTY: "",
        ...env,
      },
      encoding: "utf8",
      timeout: SCRIPT_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
    if (existsSync(realWranglerMarker)) {
      throw new Error(
        "A direct Wrangler executable was reached instead of the fake pnpm shim: "
        + readFileSync(realWranglerMarker, "utf8").trim(),
      );
    }
    const commands = existsSync(commandLog)
      ? readFileSync(commandLog, "utf8").trim().split("\n").filter(Boolean).map((line) => {
          const [cmd, ...commandArgs] = line.split("\t");
          return { cmd, args: commandArgs };
        })
      : [];
    for (const { cmd } of commands) {
      if (cmd !== "node" && cmd !== "pnpm") {
        throw new Error(`Unexpected non-fake command reached: ${cmd}`);
      }
    }
    return { ...result, commands, realWranglerReached: false };
  }

  function expectWranglerCommand(result, tokens, { configSuffix = null } = {}) {
    const found = result.commands.some(({ cmd, args }) => {
      if (cmd !== "pnpm" || args[0] !== "exec" || args[1] !== "wrangler") return false;
      if (!tokens.every((token) => args.includes(token))) return false;
      if (configSuffix && !args.some((arg) => arg.endsWith(configSuffix))) return false;
      return true;
    });
    if (!found) {
      throw new Error(
        `Expected fake Wrangler command [${tokens.join(" ")}]`
        + (configSuffix ? ` with config *${configSuffix}` : "")
        + `; recorded commands: ${JSON.stringify(result.commands)}`,
      );
    }
  }

  function deployWranglerCommands(result) {
    return result.commands.filter(({ cmd, args }) => (
      cmd === "pnpm" && args[0] === "exec" && args[1] === "wrangler" && args[2] === "deploy"
    ));
  }

  const blockedRemotePaths = [
    { name: "normal full deploy", args: [] },
    { name: "--only api", args: ["--only", "api"] },
    { name: "--only storefront", args: ["--only", "storefront"] },
    { name: "--migrate-only", args: ["--migrate-only"] },
    {
      name: "external database provider deploy",
      args: [
        "--database-provider", "postgres",
        "--database-target-host", "db.example.com",
        "--api-url", "https://api.example.com",
      ],
    },
    {
      name: "--only api --wrangler-config --health-only",
      args: ["--only", "api", "--wrangler-config", "apps/api/custom-sentinel.jsonc", "--health-only"],
    },
    { name: "--only api --plugin-sandbox", args: ["--only", "api", "--plugin-sandbox"] },
    { name: "--only api --plan paid", args: ["--only", "api", "--plan", "paid"] },
  ];

  it.each(blockedRemotePaths)("blocks $name before Wrangler when D1 ID is the sentinel", ({ args }) => {
    const result = runDeploy(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("placeholder D1 database ID detected");
    expect(result.stderr).toContain(SENTINEL_D1_ID);
    expect(result.commands).toEqual([]);
  });

  it("blocks remote mutation when D1 database_id is missing", () => {
    const result = runDeploy([
      "--only", "api",
      "--wrangler-config", "apps/api/missing-d1-id.jsonc",
      "--health-only",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("placeholder D1 database ID detected");
    expect(result.commands).toEqual([]);
  });

  const rejectedLocalPaths = [
    { name: "--local with full deploy", args: ["--local"] },
    { name: "--local --only api", args: ["--local", "--only", "api"] },
    { name: "--local --only storefront", args: ["--local", "--only", "storefront"] },
    { name: "--local --dry-run", args: ["--local", "--dry-run"] },
  ];

  it.each(rejectedLocalPaths)("rejects $name before any command", ({ args }) => {
    const result = runDeploy(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--local is supported only with --migrate-only");
    expect(result.commands).toEqual([]);
  });

  it("exits immediately for --help even with sentinel config and deploy arguments", () => {
    const result = runDeploy(["--only", "api", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: node scripts/deploy.mjs [options]");
    expect(result.stdout).toContain("--migrate-only --local");
    expect(result.stderr).toBe("");
    expect(result.commands).toEqual([]);
  });

  it("exits immediately for -h even with sentinel config and deploy arguments", () => {
    const result = runDeploy(["--only", "api", "-h"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: node scripts/deploy.mjs [options]");
    expect(result.stdout).toContain("--migrate-only --local");
    expect(result.stderr).toBe("");
    expect(result.commands).toEqual([]);
  });

  it("exits immediately for --version even with sentinel config and deploy arguments", () => {
    const result = runDeploy(["--only", "api", "--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`maven-deploy ${PACKAGE_VERSION}`);
    expect(result.stderr).toBe("");
    expect(result.commands).toEqual([]);
  });

  it("resolves deployment URLs from CLI flags, then MAVEN_*, then SCALIUS_*", async () => {
    const { resolveDeploymentUrls } = await import("./deploy.mjs");
    expect(resolveDeploymentUrls({
      args: ["--api-url", "https://cli-api.example.com", "--storefront-url", "https://cli-shop.example.com"],
      env: {
        MAVEN_API_URL: "https://maven-api.example.com",
        MAVEN_STOREFRONT_URL: "https://maven-shop.example.com",
        SCALIUS_API_URL: "https://scalius-api.example.com",
        SCALIUS_STOREFRONT_URL: "https://scalius-shop.example.com",
      },
    })).toEqual({
      apiUrl: "https://cli-api.example.com",
      storefrontUrl: "https://cli-shop.example.com",
    });
    expect(resolveDeploymentUrls({
      args: [],
      env: {
        MAVEN_API_URL: "https://maven-api.example.com",
        MAVEN_STOREFRONT_URL: "https://maven-shop.example.com",
        SCALIUS_API_URL: "https://scalius-api.example.com",
        SCALIUS_STOREFRONT_URL: "https://scalius-shop.example.com",
      },
    })).toEqual({
      apiUrl: "https://maven-api.example.com",
      storefrontUrl: "https://maven-shop.example.com",
    });
    expect(resolveDeploymentUrls({
      args: [],
      env: {
        MAVEN_API_URL: " ",
        MAVEN_STOREFRONT_URL: "",
        SCALIUS_API_URL: "https://scalius-api.example.com",
        SCALIUS_STOREFRONT_URL: "https://scalius-shop.example.com",
      },
    })).toEqual({
      apiUrl: "https://scalius-api.example.com",
      storefrontUrl: "https://scalius-shop.example.com",
    });
    expect(resolveDeploymentUrls({ args: [], env: {} })).toEqual({
      apiUrl: null,
      storefrontUrl: null,
    });
    expect(() => resolveDeploymentUrls({
      args: ["--api-url", "https://api.example.com/path"],
      env: {},
    })).toThrow("MAVEN_API_URL");
    expect(() => resolveDeploymentUrls({
      args: [],
      env: { SCALIUS_STOREFRONT_URL: "https://shop.example.com?x=1" },
    })).toThrow("SCALIUS_STOREFRONT_URL");
  });

  it("prints Maven worker URLs in operator hints when verification URLs are missing", async () => {
    const deploySource = readFileSync(deployScript, "utf8");
    expect(deploySource).toContain("https://api.businees.workers.dev");
    expect(deploySource).toContain("https://maven.businees.workers.dev");
    expect(deploySource).toContain("MAVEN_API_URL");
    expect(deploySource).toContain("MAVEN_STOREFRONT_URL");
    expect(deploySource).not.toContain("api.example.com (or set SCALIUS_API_URL)");
    expect(deploySource).not.toContain("getStorefrontCustomDomainUrl");
  });

  function assertLocalOnlyCommands(commands) {
    for (const { args } of commands) {
      if (args[0] === "exec" && args[1] === "wrangler") {
        expect(args[2]).toBe("deploy");
        expect(args).toContain("--dry-run");
      }
      expect(args).not.toContain("--remote");
      expect(args).not.toContain("migrations");
      expect(args).not.toContain("apply");
      expect(args).not.toContain("list");
    }
  }

  it("allows --migrate-only --dry-run without invoking Wrangler", () => {
    const result = runDeploy(["--migrate-only", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRY RUN: would apply D1 schema migrations.");
    expect(result.stdout).toContain("✓ Migration dry run complete.");
    expect(result.commands).toEqual([]);
  });

  it("allows --only api --dry-run with local bundling only", () => {
    const result = runDeploy(["--only", "api", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRY RUN: skipping database migrations and Worker deploy.");
    expect(result.stdout).toContain("✓ Deploy dry run complete (api).");
    assertLocalOnlyCommands(result.commands);
    expect(result.commands.some(({ cmd, args }) => (
      cmd === "pnpm" && args[0] === "exec" && args[1] === "wrangler"
      && args[2] === "deploy" && args.includes("--dry-run")
    ))).toBe(true);
  });

  it("allows --only storefront --dry-run with local bundling only", () => {
    const result = runDeploy(["--only", "storefront", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRY RUN: skipping database migrations and Worker deploy.");
    expect(result.stdout).toContain("✓ Deploy dry run complete (storefront).");
    assertLocalOnlyCommands(result.commands);
    expect(result.commands.some(({ cmd, args }) => (
      cmd === "pnpm" && args[0] === "exec" && args[1] === "wrangler"
      && args[2] === "deploy" && args.includes("--dry-run")
      && args.includes("--config") && args.includes("dist/server/wrangler.json")
    ))).toBe(true);
  });

  it("allows full --dry-run with local bundling only", () => {
    const result = runDeploy(["--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRY RUN: skipping database migrations and Worker deploys.");
    expect(result.stdout).toContain("✓ Deploy dry run complete (api + storefront).");
    assertLocalOnlyCommands(result.commands);
    const wranglerDeployDryRuns = deployWranglerCommands(result);
    expect(wranglerDeployDryRuns).toHaveLength(2);
    for (const { args } of wranglerDeployDryRuns) expect(args).toContain("--dry-run");
  });

  it("allows --migrate-only --local with the sentinel D1 ID", () => {
    const result = runDeploy(["--migrate-only", "--local"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("✓ Migrations applied.");
    expect(result.commands).toHaveLength(1);
    const [command] = result.commands;
    expect(command.cmd).toBe("pnpm");
    expect(command.args.slice(0, 5)).toEqual(["exec", "wrangler", "d1", "migrations", "apply"]);
    expect(command.args).toContain("--local");
    expect(command.args).toContain("--config");
    expect(command.args).toContain("wrangler.local.jsonc");
    expect(command.args).not.toContain("--remote");
  });

  const validRemotePaths = [
    {
      name: "normal full deploy",
      args: ["--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expectWranglerCommand(result, ["d1", "migrations", "apply", "--remote"]);
        expect(deployWranglerCommands(result)).toHaveLength(2);
      },
    },
    {
      name: "--only api",
      args: ["--only", "api", "--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expect(result.status).toBe(0);
        expectWranglerCommand(result, ["d1", "migrations", "apply", "--remote"]);
        expect(deployWranglerCommands(result)).toHaveLength(1);
      },
    },
    {
      name: "--only storefront",
      args: ["--only", "storefront", "--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expectWranglerCommand(result, ["deploy", "--config", "dist/server/wrangler.json"]);
        expect(deployWranglerCommands(result)).toHaveLength(1);
      },
    },
    {
      name: "--migrate-only",
      args: ["--migrate-only", "--yes"],
      deploymentsJson: "[]",
      check(result) {
        expect(result.status).toBe(0);
        expectWranglerCommand(result, ["d1", "migrations", "apply", "--remote"]);
        expect(result.commands).toHaveLength(1);
      },
    },
    {
      name: "external database provider deploy",
      args: [
        "--database-provider", "postgres",
        "--database-target-host", "db.example.com",
        "--api-url", "https://api.example.com",
        "--yes",
      ],
      deploymentsJson: "[]",
      check(result) {
        expectWranglerCommand(result, ["deploy"]);
        expect(deployWranglerCommands(result)).toHaveLength(1);
      },
    },
    {
      name: "--only api --wrangler-config --health-only",
      args: ["--only", "api", "--wrangler-config", "apps/api/custom-real.jsonc", "--health-only", "--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expect(result.status).toBe(0);
        expectWranglerCommand(result, ["d1", "migrations", "apply", "--remote"], {
          configSuffix: "custom-real.jsonc",
        });
        expectWranglerCommand(result, ["deploy"], { configSuffix: "custom-real.jsonc" });
      },
    },
    {
      name: "--only api --plugin-sandbox",
      args: ["--only", "api", "--plugin-sandbox", "--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expect(result.status).toBe(0);
        expectWranglerCommand(result, ["deploy"], { configSuffix: "wrangler.deploy.gen.json" });
      },
    },
    {
      name: "--only api --plan paid",
      args: ["--only", "api", "--plan", "paid", "--yes"],
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      check(result) {
        expect(result.status).toBe(0);
        expectWranglerCommand(result, ["deploy"], { configSuffix: "wrangler.deploy.gen.json" });
      },
    },
  ];

  it("allows every remote-mutating path with a valid D1 ID and user-defined rate-limit IDs", () => {
    const sentinelText = readFileSync(sentinelConfigPath, "utf8");
    const realGeneratedBefore = fileFingerprint(REAL_GENERATED_DEPLOY_CONFIG);
    rmSync(workspaceGeneratedConfigPath, { force: true });
    try {
      writeJson(sentinelConfigPath, apiConfig("api", { databaseId: REAL_D1_ID }));
      for (const path of validRemotePaths) {
        const result = runDeploy(path.args, { deploymentsJson: path.deploymentsJson });
        expect(result.stderr, `${path.name} was blocked: ${result.stderr}`).not.toContain(
          "placeholder D1 database ID detected",
        );
        expect(result.stderr).not.toContain("--local is supported only with --migrate-only");
        path.check(result);
      }
      expect(existsSync(workspaceGeneratedConfigPath)).toBe(true);
      expect(
        workspaceGeneratedConfigPath.startsWith(`${join(workspace, "apps", "api")}`),
      ).toBe(true);
      expect(fileFingerprint(REAL_GENERATED_DEPLOY_CONFIG)).toEqual(realGeneratedBefore);
    } finally {
      writeFileSync(sentinelConfigPath, sentinelText);
    }
  });

  it("keeps generated config writes inside the temporary project", () => {
    const sentinelText = readFileSync(sentinelConfigPath, "utf8");
    const realGeneratedBefore = fileFingerprint(REAL_GENERATED_DEPLOY_CONFIG);
    rmSync(workspaceGeneratedConfigPath, { force: true });
    try {
      writeJson(sentinelConfigPath, apiConfig("api", { databaseId: REAL_D1_ID }));
      const result = runDeploy(["--only", "api", "--plugin-sandbox", "--yes"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
      });
      expect(result.status).toBe(0);
      expect(existsSync(workspaceGeneratedConfigPath)).toBe(true);
      expect(fileFingerprint(REAL_GENERATED_DEPLOY_CONFIG)).toEqual(realGeneratedBefore);
    } finally {
      writeFileSync(sentinelConfigPath, sentinelText);
    }
  });

  function runDeployAsync(args, { deploymentsJson = "[]", input, env = {} } = {}) {
    rmSync(commandLog, { force: true });
    rmSync(realWranglerMarker, { force: true });
    const binDir = join(workspace, "bin");
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [deployScript, ...args], {
        cwd: workspace,
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH || ""}`,
          SCALIUS_PNPM_BIN: join(binDir, "pnpm"),
          SCALIUS_PLAN: "",
          SCALIUS_PLUGIN_SANDBOX: "",
          SCALIUS_API_URL: "",
          SCALIUS_STOREFRONT_URL: "",
          MAVEN_API_URL: "",
          MAVEN_STOREFRONT_URL: "",
          MAVEN_PLAN: "",
          MAVEN_PLUGIN_SANDBOX: "",
          SCALIUS_WRANGLER_STATE: join(workspace, ".wrangler-state"),
          DEPLOY_GUARD_COMMAND_LOG: commandLog,
          DEPLOY_GUARD_DEPLOYMENTS_JSON: deploymentsJson,
          DEPLOY_GUARD_REAL_WRANGLER_MARKER: realWranglerMarker,
          SCALIUS_DEPLOY_CONFIRM_TTY: "",
          ...env,
        },
        ...(input === undefined ? {} : { input }),
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`deploy.mjs timed out after ${SCRIPT_TIMEOUT_MS}ms`));
      }, SCRIPT_TIMEOUT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        try {
          if (existsSync(realWranglerMarker)) {
            throw new Error(
              "A direct Wrangler executable was reached instead of the fake pnpm shim: "
              + readFileSync(realWranglerMarker, "utf8").trim(),
            );
          }
          const commands = existsSync(commandLog)
            ? readFileSync(commandLog, "utf8").trim().split("\n").filter(Boolean).map((line) => {
                const [cmd, ...commandArgs] = line.split("\t");
                return { cmd, args: commandArgs };
              })
            : [];
          for (const { cmd } of commands) {
            if (cmd !== "node" && cmd !== "pnpm") {
              throw new Error(`Unexpected non-fake command reached: ${cmd}`);
            }
          }
          resolve({ status, stdout, stderr, commands, realWranglerReached: false });
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  it("fails --bootstrap preflight without an explicit API URL or with incompatible modes", () => {
    const cases = [
      {
        name: "missing explicit API URL",
        args: ["--bootstrap", "--only", "api"],
        pattern: /--bootstrap requires an explicit public API URL/,
      },
      {
        name: "storefront-only target",
        args: ["--bootstrap", "--only", "storefront", "--api-url", "https://api.example.com"],
        pattern: /--bootstrap applies only to API Worker deployments/,
      },
      {
        name: "migrate-only",
        args: ["--bootstrap", "--migrate-only", "--api-url", "https://api.example.com"],
        pattern: /--bootstrap cannot be combined with --migrate-only/,
      },
      {
        name: "health-only",
        args: [
          "--bootstrap", "--health-only", "--only", "api",
          "--wrangler-config", "apps/api/custom-real.jsonc",
          "--api-url", "https://api.example.com",
        ],
        pattern: /--bootstrap cannot be combined with --health-only/,
      },
      {
        name: "external database provider",
        args: [
          "--bootstrap", "--database-provider", "postgres",
          "--database-target-host", "db.example.com",
          "--api-url", "https://api.example.com",
        ],
        pattern: /--bootstrap skips \/readyz verification.*D1/,
      },
    ];
    for (const testCase of cases) {
      const result = runDeploy(testCase.args, { deploymentsJson: VALID_DEPLOYMENTS_JSON });
      expect(result.status, testCase.name).toBe(1);
      expect(result.stderr, testCase.name).toMatch(testCase.pattern);
      expect(result.commands, testCase.name).toEqual([]);
    }
  });

  it("rejects --bootstrap combined with --local before any remote command", () => {
    // The CLI cannot reach the --local branch (the earlier "--local requires
    // --migrate-only" guard fires first), so exercise the exported preflight
    // assertion directly. In main() this runs before checkRemoteMutationGuard
    // and before any build, migration, deploy, or other remote command.
    expect(() =>
      assertBootstrapDeploymentOptions({
        bootstrap: true,
        local: true,
        apiUrl: "https://api.example.com",
        provider: "d1",
        onlyTarget: "api",
      }),
    ).toThrow("--bootstrap cannot be combined with --local.");
  });

  it("verifies /health and defers /readyz for --bootstrap deployments", async () => {
    const sentinelText = readFileSync(sentinelConfigPath, "utf8");
    writeJson(sentinelConfigPath, apiConfig("api", { databaseId: REAL_D1_ID }));
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(request.url);
      if (request.url === "/api/v1/health") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (request.url === "/api/v1/setup") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({
          success: true,
          data: { adminExists: true, setupTokenRequired: true },
        }));
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address();
    try {
      const result = await runDeployAsync(
        ["--only", "api", "--bootstrap", "--api-url", `http://127.0.0.1:${port}`, "--yes"],
        { deploymentsJson: VALID_DEPLOYMENTS_JSON },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(requests).toContain("/api/v1/health");
      expect(requests).not.toContain("/api/v1/readyz");
      expect(result.stdout).toContain("deferred until Platform configuration is completed");
      expectWranglerCommand(result, ["deploy"]);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
      writeFileSync(sentinelConfigPath, sentinelText);
    }
  });

  it("fails --bootstrap when live API /health is unhealthy", async () => {
    const sentinelText = readFileSync(sentinelConfigPath, "utf8");
    writeJson(sentinelConfigPath, apiConfig("api", { databaseId: REAL_D1_ID }));
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(request.url);
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "unhealthy" }));
    });
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address();
    try {
      const result = await runDeployAsync(
        ["--only", "api", "--bootstrap", "--api-url", `http://127.0.0.1:${port}`, "--yes"],
        { deploymentsJson: VALID_DEPLOYMENTS_JSON },
      );
      expect(result.status).toBe(1);
      expect(requests).toContain("/api/v1/health");
      expect(requests).not.toContain("/api/v1/readyz");
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
      writeFileSync(sentinelConfigPath, sentinelText);
    }
  });

  function wranglerCalls(result) {
    return result.commands.filter(
      ({ cmd, args }) => cmd === "pnpm" && args[0] === "exec" && args[1] === "wrangler",
    );
  }

  function withRealD1Config(body) {
    const sentinelText = readFileSync(sentinelConfigPath, "utf8");
    writeFileSync(
      sentinelConfigPath,
      JSON.stringify(apiConfig("api", { databaseId: REAL_D1_ID }), null, 2),
    );
    try {
      return body();
    } finally {
      writeFileSync(sentinelConfigPath, sentinelText);
    }
  }

  it("refuses every remote mode without --yes before any Wrangler call, including --health-only", () => {
    withRealD1Config(() => {
      const modes = [
        { name: "full deploy", args: [] },
        { name: "--only api", args: ["--only", "api"] },
        { name: "--only storefront", args: ["--only", "storefront"] },
        { name: "--migrate-only", args: ["--migrate-only"] },
        {
          name: "--health-only",
          args: ["--only", "api", "--wrangler-config", "apps/api/custom-real.jsonc", "--health-only"],
        },
        {
          name: "external database provider",
          args: [
            "--database-provider",
            "postgres",
            "--database-target-host",
            "db.example.com",
            "--api-url",
            "https://api.example.com",
          ],
        },
      ];
      for (const mode of modes) {
        const result = runDeploy(mode.args, { deploymentsJson: VALID_DEPLOYMENTS_JSON });
        expect(result.status, mode.name).toBe(1);
        expect(result.stderr, mode.name).toContain("Refusing to deploy non-interactively");
        expect(result.stderr, mode.name).toContain("--yes");
        expect(wranglerCalls(result), mode.name).toEqual([]);
      }
    });
  });

  it("proceeds on a TTY when the operator types exactly deploy", () => {
    withRealD1Config(() => {
      const result = runDeploy(["--only", "api"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "deploy\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Type "deploy" to continue');
      expect(result.stdout.split('Type "deploy" to continue').length - 1).toBe(1);
      expect(result.stdout).toContain("Confirm remote deployment operation");
      expect(result.stdout).toContain("Mode: --only api");
      expect(result.stdout).toContain("API worker: api");
      expect(result.stdout).toContain(`Database: maven-commerce (${REAL_D1_ID})`);
      expect(result.stdout).toContain("Plan: free");
      expect(deployWranglerCommands(result).length).toBeGreaterThan(0);
    });
  });

  it("proceeds on a TTY for remote --migrate-only after typing deploy and prints the migration summary", () => {
    withRealD1Config(() => {
      const result = runDeploy(["--migrate-only"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "deploy\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Confirm remote D1 migration deploy");
      expect(result.stdout).toContain('Database: "maven-commerce" (remote)');
      expect(result.stdout).toContain("Mode: --migrate-only (remote)");
      expect(result.stdout).toContain("Plan: free");
      expect(wranglerCalls(result).some(({ args }) => args.includes("migrations"))).toBe(true);
    });
  });

  it("proceeds on a TTY for a full deploy after typing deploy", () => {
    withRealD1Config(() => {
      const result = runDeploy([], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "deploy\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      // Gate behavior is this test's scope: the prompt, the typed
      // confirmation, migrations, and both Worker deploys all run. The full
      // run still exits non-zero at the live Storefront build-propagation
      // step because the fake harness provides no storefront verification
      // URL — pre-existing for every confirmation mode (proven identical
      // with --yes); the pre-existing full-deploy validRemotePaths test
      // likewise does not assert process status.
      expect(result.stdout).toContain('Type "deploy" to continue');
      expect(result.stdout).not.toContain("--yes supplied");
      expect(result.stdout).toContain("Mode: full deploy (api + storefront)");
      expect(wranglerCalls(result).some(({ args }) => args.includes("migrations"))).toBe(true);
      expect(deployWranglerCommands(result).length).toBeGreaterThan(0);
    });
  });

  it("labels --health-only as remote-mutating in the TTY summary", () => {
    const result = runDeploy(
      ["--only", "api", "--wrangler-config", "apps/api/custom-real.jsonc", "--health-only"],
      {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "deploy\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("--health-only (remote-mutating; lightened post-deploy verification)");
    expect(result.stdout).toContain(REAL_D1_ID);
  });

  it("proceeds on a TTY for --only storefront after typing deploy", () => {
    withRealD1Config(() => {
      const result = runDeploy(["--only", "storefront"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "deploy\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      // Status is not asserted: the live storefront verification step needs a
      // storefront verification URL the fake harness does not provide
      // (pre-existing for every confirmation mode, including --yes).
      expect(result.stdout).toContain('Type "deploy" to continue');
      expect(result.stdout).toContain("Mode: --only storefront");
      expect(deployWranglerCommands(result).length).toBeGreaterThan(0);
    });
  });

  it("prints the external database provider in the TTY summary", () => {
    withRealD1Config(() => {
      const result = runDeploy(
        [
          "--database-provider",
          "postgres",
          "--database-target-host",
          "db.example.com",
          "--api-url",
          "https://api.example.com",
        ],
        {
          deploymentsJson: VALID_DEPLOYMENTS_JSON,
          input: "deploy\n",
          env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
        },
      );
      // Status is not asserted: the live storefront verification step needs a
      // storefront verification URL the fake harness does not provide.
      expect(result.stdout).toContain('Type "deploy" to continue');
      expect(result.stdout).toContain("Database provider: postgres");
      expect(deployWranglerCommands(result).length).toBeGreaterThan(0);
    });
  });

  it("cancels remote --migrate-only on a TTY with wrong input before any Wrangler call", () => {
    withRealD1Config(() => {
      const result = runDeploy(["--migrate-only"], {
        input: "nope\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Deployment cancelled");
      expect(wranglerCalls(result)).toEqual([]);
    });
  });

  it("cancels a full deploy on a TTY with wrong input before any remote call", () => {
    withRealD1Config(() => {
      const result = runDeploy([], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "nope\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Deployment cancelled");
      expect(result.stdout).toContain('Type "deploy" to continue');
      expect(result.stdout).toContain("Mode: full deploy (api + storefront)");
      expect(wranglerCalls(result)).toEqual([]);
    });
  });

  it("cancels with a non-zero exit and zero Wrangler calls on wrong, empty, or EOF TTY input", () => {
    withRealD1Config(() => {
      const wrong = runDeploy(["--only", "api"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "nope\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toContain("Deployment cancelled");
      expect(wrong.stderr).toContain('"nope"');
      expect(wranglerCalls(wrong)).toEqual([]);

      const empty = runDeploy(["--only", "api"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "\n",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(empty.status).toBe(1);
      expect(empty.stderr).toContain("Deployment cancelled");
      expect(wranglerCalls(empty)).toEqual([]);

      const eof = runDeploy(["--only", "api"], {
        deploymentsJson: VALID_DEPLOYMENTS_JSON,
        input: "",
        env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      });
      expect(eof.status).toBe(1);
      expect(eof.stderr).toContain("<eof>");
      expect(wranglerCalls(eof)).toEqual([]);
    });
  });

  it("never prompts for dry-run or local-only modes even when a TTY is forced", () => {
    const dryApi = runDeploy(["--only", "api", "--dry-run"], {
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
    });
    expect(dryApi.status, dryApi.stderr).toBe(0);
    expect(dryApi.stdout).not.toContain('Type "deploy" to continue');

    const dryMigrate = runDeploy(["--migrate-only", "--dry-run"], {
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
    });
    expect(dryMigrate.status, dryMigrate.stderr).toBe(0);
    expect(dryMigrate.stdout).not.toContain('Type "deploy" to continue');

    const local = runDeploy(["--migrate-only", "--local"], {
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
    });
    expect(local.status, local.stderr).toBe(0);
    expect(local.stdout).not.toContain('Type "deploy" to continue');

    const dryFull = runDeploy(["--dry-run"], {
      deploymentsJson: VALID_DEPLOYMENTS_JSON,
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
    });
    expect(dryFull.status, dryFull.stderr).toBe(0);
    expect(dryFull.stdout).not.toContain('Type "deploy" to continue');
  });

  it("refuses --bootstrap without --yes before any remote call", () => {
    withRealD1Config(() => {
      const result = runDeploy(
        ["--only", "api", "--bootstrap", "--api-url", "http://127.0.0.1:9"],
        { deploymentsJson: VALID_DEPLOYMENTS_JSON },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Refusing to deploy non-interactively");
      expect(result.stdout).not.toContain('Type "deploy" to continue');
      expect(wranglerCalls(result)).toEqual([]);
    });
  });

  it("rejects invalid bootstrap combinations before the confirmation prompt", () => {
    const result = runDeploy(["--bootstrap", "--migrate-only"], {
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
      input: "deploy\n",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('Type "deploy" to continue');
    expect(wranglerCalls(result)).toEqual([]);
  });

  it("documents --yes in help and never prompts for it", () => {
    const result = runDeploy(["--help"], {
      env: { SCALIUS_DEPLOY_CONFIRM_TTY: "1" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--yes");
    expect(result.stdout).not.toContain('Type "deploy" to continue');
    expect(wranglerCalls(result)).toEqual([]);
  });
});

describe("confirmRemoteDeployment helper (unit)", () => {
  const summary = "Confirm remote deployment operation:\n  Mode: test";

  it("proceeds immediately when --yes is supplied", async () => {
    const logs = [];
    const confirmed = await confirmRemoteDeployment(summary, {
      yes: true,
      isTTY: false,
      log: (line) => logs.push(line),
      error: () => {},
    });
    expect(confirmed).toBe(true);
    expect(logs.join("\n")).toContain("--yes supplied");
  });

  it("never reads input when --yes is supplied, even on a TTY", async () => {
    const confirmed = await confirmRemoteDeployment(summary, {
      yes: true,
      isTTY: true,
      readLine: () => {
        throw new Error("readLine must not be called when --yes is supplied");
      },
      log: () => {},
      error: () => {},
    });
    expect(confirmed).toBe(true);
  });

  it("refuses non-TTY execution without --yes", async () => {
    const errors = [];
    const confirmed = await confirmRemoteDeployment(summary, {
      isTTY: false,
      log: () => {},
      error: (line) => errors.push(line),
    });
    expect(confirmed).toBe(false);
    expect(errors.join("\n")).toContain("Refusing to deploy non-interactively");
    expect(errors.join("\n")).toContain("--yes");
  });

  it("requires the exact deploy answer on a TTY", async () => {
    const logs = [];
    const confirmed = await confirmRemoteDeployment(summary, {
      isTTY: true,
      readLine: async () => "deploy",
      log: (line) => logs.push(line),
      error: () => {},
    });
    expect(confirmed).toBe(true);
    const output = logs.join("\n");
    expect(output).toContain(summary);
    expect(output).toContain('Type "deploy" to continue');
  });

  it.each([
    ["nope", '"nope"'],
    ["", '""'],
    [null, "<eof>"],
    ["DEPLOY", '"DEPLOY"'],
    [" deploy", '" deploy"'],
    ["deploy ", '"deploy "'],
  ])("cancels on TTY input %j", async (answer, shown) => {
    const errors = [];
    const confirmed = await confirmRemoteDeployment(summary, {
      isTTY: true,
      readLine: async () => answer,
      log: () => {},
      error: (line) => errors.push(line),
    });
    expect(confirmed).toBe(false);
    expect(errors.join("\n")).toContain("Deployment cancelled");
    expect(errors.join("\n")).toContain(shown);
  });

  it("defaults isTTY from SCALIUS_DEPLOY_CONFIRM_TTY and fails closed on EOF", async () => {
    const previous = process.env.SCALIUS_DEPLOY_CONFIRM_TTY;
    process.env.SCALIUS_DEPLOY_CONFIRM_TTY = "1";
    try {
      const errors = [];
      const confirmed = await confirmRemoteDeployment(summary, {
        readLine: async () => null,
        log: () => {},
        error: (line) => errors.push(line),
      });
      expect(confirmed).toBe(false);
      // Must cancel on the interactive branch (EOF), not refuse as
      // non-TTY: this pins that the env hatch enabled the prompt path.
      expect(errors.join("\n")).toContain("Deployment cancelled");
      expect(errors.join("\n")).toContain("<eof>");
      expect(errors.join("\n")).not.toContain("Refusing to deploy non-interactively");
    } finally {
      if (previous === undefined) {
        delete process.env.SCALIUS_DEPLOY_CONFIRM_TTY;
      } else {
        process.env.SCALIUS_DEPLOY_CONFIRM_TTY = previous;
      }
    }
  });

  it("selects the interactive path from real stdin/stdout TTY defaults", async () => {
    const previousHatch = process.env.SCALIUS_DEPLOY_CONFIRM_TTY;
    delete process.env.SCALIUS_DEPLOY_CONFIRM_TTY;
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(process.stdout, "isTTY", {
        value: true,
        configurable: true,
        writable: true,
      });
      const logs = [];
      const errors = [];
      const confirmed = await confirmRemoteDeployment(summary, {
        readLine: async () => "deploy",
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      });
      // No hatch: isTTY must come from the stdin/stdout defaults, which
      // selects the interactive path; the exact 'deploy' answer confirms.
      expect(confirmed).toBe(true);
      expect(logs.join("\n")).toContain('Type "deploy" to continue');
      expect(errors).toEqual([]);
    } finally {
      if (stdinDescriptor === undefined) {
        delete process.stdin.isTTY;
      } else {
        Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
      }
      if (stdoutDescriptor === undefined) {
        delete process.stdout.isTTY;
      } else {
        Object.defineProperty(process.stdout, "isTTY", stdoutDescriptor);
      }
      if (previousHatch === undefined) {
        delete process.env.SCALIUS_DEPLOY_CONFIRM_TTY;
      } else {
        process.env.SCALIUS_DEPLOY_CONFIRM_TTY = previousHatch;
      }
    }
  });
});

describe("Storefront post-deployment verification path", () => {
  it("warmStorefrontPath verifies '/' not '/health'", async () => {
    const { warmStorefrontPath } = await import("./deploy.mjs");

    const calledUrls = [];
    const fetchImpl = async (input) => {
      calledUrls.push(String(input));
      return new Response(null, {
        status: 200,
        statusText: "OK",
        headers: {
          "X-Storefront-Build": "test-build-id",
          "Cache-Control": "no-cache",
        },
      });
    };

    const result = await warmStorefrontPath(
      "https://maven.businees.workers.dev",
      "/",
      { expectedBuildId: "test-build-id", fetchImpl },
    );

    expect(result.servedBuildId).toBe("test-build-id");
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toBe("https://maven.businees.workers.dev/");
    expect(calledUrls[0]).not.toContain("/health");
  });

  it("warmStorefrontPath calls the provided path", async () => {
    const { warmStorefrontPath } = await import("./deploy.mjs");

    const calledUrls = [];
    const fetchImpl = async (input) => {
      calledUrls.push(String(input));
      return new Response(null, {
        status: 200,
        statusText: "OK",
        headers: {
          "X-Storefront-Build": "test-build-id",
          "Cache-Control": "no-cache",
        },
      });
    };

    const result = await warmStorefrontPath(
      "https://maven.businees.workers.dev",
      "/health",
      { expectedBuildId: "test-build-id", fetchImpl },
    );

    expect(calledUrls[0]).toBe("https://maven.businees.workers.dev/health");
  });

  it("warmStorefrontPath retries on fetch failure and preserves error behavior", async () => {
    const { warmStorefrontPath } = await import("./deploy.mjs");

    let attempts = 0;
    const fetchImpl = async () => {
      attempts += 1;
      throw new Error("network error");
    };

    await expect(
      warmStorefrontPath(
        "https://maven.businees.workers.dev",
        "/",
        {
          expectedBuildId: "test-build-id",
          fetchImpl,
          maxAttempts: 2,
          retryDelayMs: 0,
          timeoutMs: 100,
        },
      ),
    ).rejects.toThrow("Storefront warm verification failed");

    expect(attempts).toBe(2);
  });

  it("warmStorefrontPath fails when build ID does not match", async () => {
    const { warmStorefrontPath } = await import("./deploy.mjs");

    const fetchImpl = async () => {
      return new Response(null, {
        status: 200,
        statusText: "OK",
        headers: {
          "X-Storefront-Build": "wrong-build-id",
          "Cache-Control": "no-cache",
        },
      });
    };

    await expect(
      warmStorefrontPath(
        "https://maven.businees.workers.dev",
        "/",
        { expectedBuildId: "test-build-id", fetchImpl, maxAttempts: 1, retryDelayMs: 0 },
      ),
    ).rejects.toThrow("Storefront warm verification failed");
  });
});

describe("verifyStorefrontDeploy selects the homepage path", () => {
  let workspace;
  let buildIdPath;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "maven-verify-storefront-"));
    mkdirSync(join(workspace, "apps", "storefront", "src", "config"), {
      recursive: true,
    });
    buildIdPath = join(workspace, "apps", "storefront", "src", "config", "build-id.ts");
    writeFileSync(buildIdPath, 'export const BUILD_ID = "test-build-id";\n');
  });

  afterAll(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("calls warmStorefrontPath with '/' not '/health'", async () => {
    const { verifyStorefrontDeploy } = await import("./deploy.mjs");

    const calledPaths = [];
    const warmStorefrontPathImpl = async (_url, path, _opts) => {
      calledPaths.push(path);
      return { attempt: 1, cacheStatus: "HIT", servedBuildId: "test-build-id" };
    };

    await verifyStorefrontDeploy(
      {
        deploymentUrls: {
          storefrontUrl: "https://maven.businees.workers.dev",
          apiUrl: "https://api.businees.workers.dev",
        },
      },
      {
        warmStorefrontPathImpl,
        resolveStorefrontVerificationUrlImpl: async () =>
          "https://maven.businees.workers.dev",
        warmStorefrontAfterDeployImpl: async () => {},
        runJsonImpl: () => JSON.parse(VALID_DEPLOYMENTS_JSON),
      },
    );

    expect(calledPaths).toEqual(["/"]);
    expect(calledPaths).not.toContain("/health");
  });

  it("captures '/health' if the call site is reverted", async () => {
    const { verifyStorefrontDeploy } = await import("./deploy.mjs");

    const calledPaths = [];
    const warmStorefrontPathImpl = async (_url, path, _opts) => {
      calledPaths.push(path);
      throw new Error("Storefront warm verification failed");
    };

    await expect(
      verifyStorefrontDeploy(
        {
          deploymentUrls: {
            storefrontUrl: "https://maven.businees.workers.dev",
            apiUrl: "https://api.businees.workers.dev",
          },
        },
        {
          warmStorefrontPathImpl,
          resolveStorefrontVerificationUrlImpl: async () =>
            "https://maven.businees.workers.dev",
          warmStorefrontAfterDeployImpl: async () => {},
          runJsonImpl: () => JSON.parse(VALID_DEPLOYMENTS_JSON),
        },
      ),
    ).rejects.toThrow("Storefront warm verification failed");

    // If the call site were reverted to "/health", this would contain "/health".
    expect(calledPaths).toEqual(["/"]);
    expect(calledPaths).not.toContain("/health");
  });
});

describe("verifyApiDeploy initial bootstrap verification mode", () => {
  const config = { name: "api" };
  const apiUrl = "https://api.example.com";
  const deployments = JSON.parse(VALID_DEPLOYMENTS_JSON);

  function apiVerificationDeps() {
    const runJsonCalls = [];
    const healthCalls = [];
    const readinessCalls = [];
    const logs = [];
    const warnings = [];
    return {
      runJsonCalls,
      healthCalls,
      readinessCalls,
      logs,
      warnings,
      deps: {
        runJsonImpl: (command, label, cwd) => {
          runJsonCalls.push({ command, label, cwd });
          return deployments;
        },
        verifyHttpOkImpl: async (url, label) => {
          healthCalls.push({ url, label });
        },
        sampleApiReadinessImpl: async (url, options) => {
          readinessCalls.push({ url, options });
        },
        log: (...args) => logs.push(args.join(" ")),
        warn: (...args) => warnings.push(args.join(" ")),
      },
    };
  }

  it("preserves full /health and /readyz verification in normal mode", async () => {
    const { verifyApiDeploy } = await import("./deploy.mjs");
    expect(typeof verifyApiDeploy).toBe("function");
    const capture = apiVerificationDeps();

    await verifyApiDeploy(
      config,
      null,
      {
        deploymentUrls: { apiUrl },
        migrationsApplied: true,
        databaseProvider: "d1",
      },
      capture.deps,
    );

    expect(capture.runJsonCalls).toHaveLength(1);
    expect(capture.runJsonCalls[0].command).toContain("wrangler deployments list --json");
    expect(capture.healthCalls).toEqual([
      { url: `${apiUrl}/api/v1/health`, label: "Verify live API /health" },
    ]);
    expect(capture.readinessCalls).toEqual([
      {
        url: apiUrl,
        options: { migrationsApplied: true, expectedDatabaseProvider: "d1" },
      },
    ]);
  });

  it("still fails normal mode when /readyz readiness verification fails", async () => {
    const { verifyApiDeploy } = await import("./deploy.mjs");
    expect(typeof verifyApiDeploy).toBe("function");
    const capture = apiVerificationDeps();
    capture.deps.sampleApiReadinessImpl = async () => {
      throw new Error("API /readyz did not recover during deploy verification.");
    };

    await expect(verifyApiDeploy(
      config,
      null,
      { deploymentUrls: { apiUrl }, migrationsApplied: false, databaseProvider: "d1" },
      capture.deps,
    )).rejects.toThrow("API /readyz did not recover during deploy verification.");
    expect(capture.healthCalls).toHaveLength(1);
  });

  it("verifies /health and defers /readyz in explicit bootstrap mode", async () => {
    const { verifyApiDeploy } = await import("./deploy.mjs");
    expect(typeof verifyApiDeploy).toBe("function");
    const capture = apiVerificationDeps();

    await verifyApiDeploy(
      config,
      null,
      {
        deploymentUrls: { apiUrl },
        bootstrap: true,
        migrationsApplied: false,
        databaseProvider: "d1",
      },
      capture.deps,
    );

    expect(capture.runJsonCalls).toHaveLength(1);
    expect(capture.healthCalls).toEqual([
      { url: `${apiUrl}/api/v1/health`, label: "Verify live API /health" },
    ]);
    expect(capture.readinessCalls).toEqual([]);
    const output = capture.logs.join("\n");
    expect(output).toMatch(/API \/readyz readiness verification deferred until Platform configuration is completed/i);
  });

  it("rejects bootstrap mode without an explicit API URL instead of skipping live checks", async () => {
    const { verifyApiDeploy } = await import("./deploy.mjs");
    expect(typeof verifyApiDeploy).toBe("function");
    const capture = apiVerificationDeps();

    await expect(verifyApiDeploy(
      config,
      null,
      { deploymentUrls: {}, bootstrap: true },
      capture.deps,
    )).rejects.toThrow(/--bootstrap requires an explicit public API URL/);
    expect(capture.healthCalls).toEqual([]);
    expect(capture.readinessCalls).toEqual([]);
    expect(capture.warnings).toEqual([]);
  });

  it("fails bootstrap mode when live API /health is unhealthy", async () => {
    const { verifyApiDeploy } = await import("./deploy.mjs");
    expect(typeof verifyApiDeploy).toBe("function");
    const capture = apiVerificationDeps();
    capture.deps.verifyHttpOkImpl = async () => {
      throw new Error("Verify live API /health returned 503: unhealthy");
    };

    await expect(verifyApiDeploy(
      config,
      null,
      { deploymentUrls: { apiUrl }, bootstrap: true },
      capture.deps,
    )).rejects.toThrow("Verify live API /health returned 503: unhealthy");
    expect(capture.readinessCalls).toEqual([]);
    expect(capture.logs.join("\n")).not.toContain("deferred until Platform configuration is completed");
  });
});
