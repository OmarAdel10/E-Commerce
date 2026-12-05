/**
 * Fail-closed safeguards for the Egyptian COD deposit acceptance bootstrap.
 *
 * The bootstrap renames markets, changes the shop currency, rewrites shipping
 * rates and enables cash on delivery. Those writes must never land on a real
 * store, so the script only runs when the operator proves the target is an
 * isolated local acceptance environment:
 *
 *   SCALIUS_EGYPT_ACCEPTANCE=1      explicit opt-in, required
 *   SCALIUS_WRANGLER_STATE=<dir>    the isolated local wrangler state directory
 *   SCALIUS_API_URL                 local API target (default http://127.0.0.1:8787)
 *   SCALIUS_ADMIN_URL               local dashboard origin (default http://localhost:4323)
 *
 * The state directory must exist, must live outside the repository (the
 * repository's own .wrangler/state is the normal development store) and must
 * look like a local wrangler state root. Every rule is checked before the
 * bootstrap signs in or sends a single request.
 *
 * The local URL and state-path rules reuse the repository's own development
 * helpers (scripts/dev-local-utils.mjs) instead of re-implementing them.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertLocalUrl, resolveLocalStatePath } from "../../../scripts/dev-local-utils.mjs";

import {
  assertAcceptanceApiStateBinding,
  canonicalPath,
  isPathInside,
} from "./manual-cod-deposit-acceptance.state-binding.mjs";

export const ACCEPTANCE_OPT_IN_VARIABLE = "SCALIUS_EGYPT_ACCEPTANCE";
export const ACCEPTANCE_STATE_VARIABLE = "SCALIUS_WRANGLER_STATE";

/** The repository root, derived from this file (apps/storefront/scripts/...). */
export function repositoryRootFrom(importMetaUrl) {
  return resolve(fileURLToPath(new URL(".", importMetaUrl)), "../../..");
}

/**
 * Prove the target is an isolated local acceptance environment.
 *
 * Throws with an actionable message when any rule is not met; returns the
 * resolved API URL, dashboard origin and isolated state directory otherwise.
 *
 * The rules only describe the environment: they say nothing about the process
 * that actually answers on the API port. Use assertAcceptanceEnvironmentReady
 * to also prove that binding.
 */
export function assertIsolatedAcceptanceEnvironment({ env, repoRoot }) {
  if (env[ACCEPTANCE_OPT_IN_VARIABLE] !== "1") {
    throw new Error(
      `Refusing to run: set ${ACCEPTANCE_OPT_IN_VARIABLE}=1 to confirm the target is an isolated acceptance store.`,
    );
  }

  const apiUrl = env.SCALIUS_API_URL ?? "http://127.0.0.1:8787";
  assertLocalUrl(apiUrl);
  const adminUrl = env.SCALIUS_ADMIN_URL ?? "http://localhost:4323";
  if (!isLocalUrl(adminUrl)) {
    throw new Error(`Refusing to run: the dashboard origin must be a local development server, got ${adminUrl}.`);
  }

  const configuredState = env[ACCEPTANCE_STATE_VARIABLE];
  if (!configuredState) {
    throw new Error(
      `Refusing to run: set ${ACCEPTANCE_STATE_VARIABLE} to the isolated local state directory of the acceptance stack ` +
      "(the repository's own .wrangler/state holds the normal development store and is never accepted).",
    );
  }
  const stateDir = resolveLocalStatePath(repoRoot, configuredState);
  const canonicalRepoRoot = canonicalPath(repoRoot);
  if (resolve(stateDir) === resolve(repoRoot, ".wrangler", "state")) {
    throw new Error(
      "Refusing to run: the normal development store (.wrangler/state) is not an isolated acceptance store.",
    );
  }
  if (isPathInside(canonicalRepoRoot, stateDir)) {
    throw new Error(`Refusing to run: the isolated state directory must live outside the repository: ${stateDir}`);
  }
  if (!existsSync(stateDir) || !statSync(stateDir).isDirectory()) {
    throw new Error(`Refusing to run: the isolated state directory does not exist: ${stateDir}`);
  }
  const realState = canonicalPath(stateDir);
  if (isPathInside(canonicalRepoRoot, realState)) {
    throw new Error(`Refusing to run: the isolated state directory resolves inside the repository: ${realState}`);
  }
  if (!existsSync(resolve(realState, "v3"))) {
    throw new Error(
      `Refusing to run: ${realState} is not a local wrangler state directory (no v3 directory); ` +
      "start the acceptance stack with 'pnpm dev --state <dir>' first.",
    );
  }

  return { apiUrl, adminUrl, stateDir: realState };
}

/**
 * The gate the bootstrap runs before it reads a credential or sends a request:
 * the environment must describe an isolated acceptance store and the running
 * local API must be proven to be bound to that very state directory.
 *
 * The environment variable alone is never enough: it only repeats what the
 * operator typed, while a normal development stack keeps serving the
 * repository's own .wrangler/state. The binding is therefore proven against
 * the running process, without sending a single request.
 */
export function assertAcceptanceEnvironmentReady({ env, repoRoot }) {
  const environment = assertIsolatedAcceptanceEnvironment({ env, repoRoot });
  const binding = assertAcceptanceApiStateBinding({
    apiUrl: environment.apiUrl,
    stateDir: environment.stateDir,
  });
  return { ...environment, binding };
}

function isLocalUrl(value) {
  try {
    assertLocalUrl(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The bootstrap rewrites store settings, so it only runs against an empty
 * store: products and live orders mean somebody is trading there.
 */
export function assertEmptyAcceptanceStore({ products = [], orders = [], scanComplete = true }) {
  const liveProducts = products.filter((product) => product && product.trashed !== true && !product.deletedAt);
  if (liveProducts.length > 0) {
    throw new Error(
      `Refusing to run: the target store already holds ${liveProducts.length} active product(s); ` +
      "the acceptance store must be empty.",
    );
  }
  const liveOrders = orders.filter((order) => order && order.status !== "cancelled");
  if (liveOrders.length > 0) {
    const prefix = scanComplete
      ? `Refusing to run: the target store already holds ${liveOrders.length} order(s) that are not cancelled; `
      : `Refusing to run: at least ${liveOrders.length} live order(s) found in pages scanned (pagination stopped early); `;
    throw new Error(
      prefix + "the acceptance store must be empty.",
    );
  }
}
