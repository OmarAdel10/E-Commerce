/**
 * Proof that the running local API is bound to the claimed acceptance state
 * directory.
 *
 * The environment variable that names the state directory is only a claim: it
 * repeats what the operator typed and says nothing about the process that
 * actually answers on the API port. A normal development stack keeps serving
 * the repository's own .wrangler/state while the operator points
 * SCALIUS_WRANGLER_STATE somewhere else, and a bootstrap that trusts the
 * variable would rewrite the wrong store.
 *
 * The proof therefore reads the operating system, without sending a single
 * request:
 *
 *   1. the process that listens on the API port must be a wrangler
 *      development process, and its --persist-to argument must resolve to the
 *      claimed directory (relative values resolve against the process working
 *      directory, which is what wrangler itself does);
 *   2. that wrangler process tree must hold state files open inside the
 *      claimed directory, so the running worker really uses that state and not
 *      only a command line that claims it.
 *
 * Both signals have to agree with the claimed directory. Anything else - no
 * listener, another state directory, a process that is not wrangler, an
 * ambiguous port - is refused.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

/** Run a command and collect its output without ever throwing on a non-zero exit. */
function runCommand(command, args) {
  try {
    const output = execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output };
  } catch (error) {
    const output = [error.stdout, error.stderr]
      .filter((part) => part !== undefined && part !== null)
      .map((part) => String(part))
      .join("");
    return { ok: false, output, code: error.code, status: error.status };
  }
}

/**
 * The canonical form of a path: absolute, normalized and with every symlink
 * resolved. Paths that do not exist yet are resolved through their closest
 * existing ancestor, so a missing leaf still gets a stable answer.
 */
export function canonicalPath(target) {
  const absolute = resolve(target);
  try {
    return realpathSync.native(absolute);
  } catch {
    // the path does not exist (yet): keep going with the closest ancestor
  }
  const trailing = [];
  let current = absolute;
  while (true) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    trailing.unshift(basename(current));
    try {
      return resolve(realpathSync.native(parent), ...trailing);
    } catch {
      current = parent;
    }
  }
}

/**
 * Whether a path lives inside a directory. The comparison is separator aware
 * and runs on canonical paths, so a sibling whose name merely starts with the
 * directory name is outside, a directory named "..something" is inside, and a
 * symlink is judged by the directory it really points at.
 */
export function isPathInside(parent, child) {
  const canonicalParent = canonicalPath(parent);
  const canonicalChild = canonicalPath(child);
  if (canonicalParent === canonicalChild) return true;
  const prefix = canonicalParent.endsWith(sep) ? canonicalParent : canonicalParent + sep;
  return canonicalChild.startsWith(prefix);
}

function readProcessArguments(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const arguments_ = raw.split("\0").filter((part) => part.length > 0);
    if (arguments_.length > 0) return arguments_;
  } catch {
    // /proc is unavailable or unreadable: fall back to ps
  }
  const ps = runCommand("ps", ["-ww", "-o", "args=", "-p", String(pid)]);
  const line = ps.output.trim();
  return line ? line.split(/\s+/) : [];
}

function readProcessWorkingDirectory(pid) {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    // /proc is unavailable or unreadable: fall back to lsof
  }
  const lsof = runCommand("lsof", ["-p", String(pid), "-a", "-d", "cwd", "-Fn"]);
  const name = lsof.output.split("\n").find((line) => line.startsWith("n"));
  return name ? name.slice(1) : null;
}

function readProcessTable() {
  const ps = runCommand("ps", ["-A", "-o", "pid=,ppid="]);
  const table = new Map();
  for (const line of ps.output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (match) table.set(Number(match[1]), Number(match[2]));
  }
  return table;
}

function ancestorChain(pid, table) {
  const chain = [];
  const seen = new Set();
  let current = pid;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = table.get(current) ?? 0;
  }
  return chain;
}

function descendantPids(rootPid, table) {
  const children = new Map();
  for (const [pid, parentPid] of table) {
    const siblings = children.get(parentPid) ?? [];
    siblings.push(pid);
    children.set(parentPid, siblings);
  }
  const found = [];
  const stack = [...(children.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop();
    found.push(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return found;
}

function isWranglerDevProcess(arguments_) {
  const mentionsWrangler = arguments_.some((argument) =>
    argument.includes("/wrangler/") || argument.includes("wrangler-dist"));
  return mentionsWrangler && arguments_.includes("dev");
}

function readPersistToArgument(arguments_) {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--persist-to") return arguments_[index + 1] ?? null;
    if (argument.startsWith("--persist-to=")) return argument.slice("--persist-to=".length);
  }
  return null;
}

/** The closest ancestor that is a wrangler development process with a --persist-to. */
function findBindingAncestor(chain) {
  for (const pid of chain) {
    const arguments_ = readProcessArguments(pid);
    if (!isWranglerDevProcess(arguments_)) continue;
    const persistTo = readPersistToArgument(arguments_);
    if (!persistTo) continue;
    return { pid, persistTo };
  }
  return null;
}

/** The one wrangler stack that answers the port, or a refusal when it is ambiguous. */
export function selectBindingAncestor(bindings) {
  const pids = [...new Set(bindings.map((binding) => binding.pid))];
  if (pids.length !== 1) {
    throw new Error(
      `Refusing to run: the API port is answered by more than one wrangler stack (pids ${pids.join(", ")}); ` +
      "the state directory of the target is ambiguous.",
    );
  }
  return bindings[0];
}

function resolveApiPort(apiUrl) {
  const url = new URL(apiUrl);
  if (url.port) return Number(url.port);
  if (url.protocol === "https:") return 443;
  if (url.protocol === "http:") return 80;
  throw new Error(`Refusing to run: the API URL must use http or https: ${apiUrl}`);
}

function listeningPids(port) {
  const lsof = runCommand("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (!lsof.ok && lsof.code === "ENOENT") {
    throw new Error(
      "Refusing to run: lsof is required to prove which local process serves the API port.",
    );
  }
  const pids = lsof.output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map((line) => Number(line));
  return [...new Set(pids)];
}

function openFilesUnder(pid, directory) {
  const lsof = runCommand("lsof", ["-p", String(pid), "-Fn"]);
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  return lsof.output
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1))
    .filter((name) => name.startsWith(prefix));
}

/**
 * Prove that the local API answering on the API port uses the claimed state
 * directory. Throws with an actionable message when the proof fails and
 * returns the proven binding otherwise.
 */
export function assertAcceptanceApiStateBinding({ apiUrl, stateDir }) {
  const port = resolveApiPort(apiUrl);
  const listenerPids = listeningPids(port);
  if (listenerPids.length === 0) {
    throw new Error(
      `Refusing to run: no local API is listening on port ${port}; start the acceptance stack against the ` +
      "isolated state directory first so the target can be proven.",
    );
  }

  const table = readProcessTable();
  const bindings = listenerPids.map((pid) => findBindingAncestor(ancestorChain(pid, table)));
  if (bindings.some((binding) => binding === null)) {
    throw new Error(
      `Refusing to run: the local API on port ${port} is not a wrangler development process, so its state ` +
      "directory cannot be proven.",
    );
  }

  const binding = selectBindingAncestor(bindings);
  const workingDirectory = readProcessWorkingDirectory(binding.pid) ?? process.cwd();
  const boundStateDir = canonicalPath(
    isAbsolute(binding.persistTo) ? binding.persistTo : resolve(workingDirectory, binding.persistTo),
  );
  const claimedStateDir = canonicalPath(stateDir);
  if (boundStateDir !== claimedStateDir) {
    throw new Error(
      `Refusing to run: the local API on port ${port} is bound to ${boundStateDir}, not the claimed acceptance ` +
      `state directory ${claimedStateDir}.`,
    );
  }

  const processIds = [binding.pid, ...descendantPids(binding.pid, table)];
  const holders = processIds.filter((pid) => openFilesUnder(pid, claimedStateDir).length > 0);
  if (holders.length === 0) {
    throw new Error(
      `Refusing to run: the local API on port ${port} does not hold any state file inside ${claimedStateDir}; ` +
      "the state directory of the target cannot be proven.",
    );
  }

  return { apiPort: port, bindingPid: binding.pid, stateDir: claimedStateDir };
}
