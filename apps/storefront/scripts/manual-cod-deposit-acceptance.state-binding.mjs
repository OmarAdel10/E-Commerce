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
 *   1. the process that listens on the API port must run the workerd
 *      executable that the installed wrangler ships, and one of its ancestors
 *      must be a wrangler development process whose --persist-to argument
 *      resolves to the claimed directory (relative values resolve against the
 *      working directory of the wrangler process, which is what wrangler itself
 *      does);
 *   2. that wrangler process tree must hold state files open inside the
 *      claimed directory, so the running worker really uses that state and not
 *      only a command line that claims it.
 *
 * Identity rule for step 1: the command line of a process is not evidence.
 * A process can rewrite the arguments the kernel reports for it - node writes
 * its whole argument region when process.title is assigned - and a program
 * that is started with a chosen command line reports that command line while
 * it runs entirely different code. The proof therefore anchors the identity
 * on the executable the kernel keeps for the process in /proc/<pid>/exe: a
 * process cannot point that entry at another file, it can only run another
 * file. The process that answers the API port must therefore run the workerd
 * executable of the installed wrangler, and the expected executables are
 * derived from the manifests of the installed packages: wrangler depends on
 * workerd, workerd depends on the platform packages, and the native binary
 * lives inside the platform package.
 *
 * The command line of the wrangler process is then only corroboration: a
 * process counts as wrangler when it runs node and the script node executes
 * is, after every symlink is resolved, an entry script of the wrangler package
 * that is installed in this workspace. The script is read from the command
 * line the way node reads it, because node accepts options before the script
 * path - the wrangler child process for example is started as "node
 * --no-warnings wrangler-dist/cli.js dev" - and an argument that merely
 * carries the path of an entry script proves nothing. The entry scripts are
 * derived from that package' own manifest (its main field and its bin
 * entries) and are resolved through node's own resolver, so the proof follows
 * the pnpm store layout instead of a hardcoded path. A command line that
 * merely mentions "wrangler" - a script of the same name somewhere else, a
 * copied file, a fake server - proves nothing and is refused. When the script
 * entry point cannot be established - an unknown node option, a command line
 * that only evaluates code - the proof refuses instead of guessing.
 *
 * The listening process is usually the workerd child of the wrangler process,
 * so the ancestors of the listener are searched for the wrangler process
 * itself. When the working directory of that process cannot be read - for
 * example because the directory was deleted while the stack kept running - the
 * proof refuses: the working directory of the bootstrap process is never used
 * as a substitute.
 *
 * What this proof does and does not cover: it refuses a process that merely
 * claims to be wrangler, whether it names an entry script in an argument,
 * rewrites its process title, or reports a command line that was chosen when
 * it was started. It does not refuse a hostile process of the same user that
 * runs the genuine workerd executable, or that writes the state files
 * directly: no check inside the operating system can tell those apart from
 * the real stack, and closing that gap needs a trust boundary outside this
 * process - a different user, a container, or a supervisor the same user
 * cannot influence.
 *
 * Both signals have to agree with the claimed directory. Anything else - no
 * listener, another state directory, a process that is not wrangler, an
 * ambiguous port - is refused.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

const requireFromHere = createRequire(import.meta.url);
let cachedWranglerEntryScripts = null;
let cachedWorkerdExecutables = null;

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

/**
 * The manifest of the wrangler package installed in this workspace.
 *
 * It is resolved through node's own resolver, so the pnpm store layout is
 * followed instead of a hardcoded path.
 */
function wranglerManifest() {
  let manifestPath;
  try {
    manifestPath = requireFromHere.resolve("wrangler/package.json");
  } catch {
    throw new Error(
      `Refusing to run: the installed wrangler package could not be resolved from ${import.meta.dirname}; ` +
      "install the workspace dependencies before proving which state directory the local API uses.",
    );
  }

  try {
    return { manifestPath, manifest: JSON.parse(readFileSync(manifestPath, "utf8")) };
  } catch {
    throw new Error(
      `Refusing to run: the manifest of the installed wrangler package could not be read: ${manifestPath}.`,
    );
  }
}

/**
 * The entry scripts of the wrangler package installed in this workspace.
 *
 * They are derived from the package manifest itself (its main field and its
 * bin entries) and resolved through node's own resolver, so the pnpm store
 * layout is followed instead of a hardcoded path.
 */
function wranglerEntryScripts() {
  if (cachedWranglerEntryScripts) return cachedWranglerEntryScripts;

  const { manifestPath, manifest } = wranglerManifest();
  const packageRoot = dirname(manifestPath);
  const candidates = [];
  if (typeof manifest.main === "string") candidates.push(manifest.main);
  const bins = typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {});
  for (const bin of bins) {
    if (typeof bin === "string") candidates.push(bin);
    else if (typeof bin?.path === "string") candidates.push(bin.path);
  }
  if (candidates.length === 0) {
    throw new Error(
      `Refusing to run: the installed wrangler package exposes no entry script: ${manifestPath}.`,
    );
  }

  cachedWranglerEntryScripts = [
    ...new Set(candidates.map((candidate) => canonicalPath(resolve(packageRoot, candidate)))),
  ];
  return cachedWranglerEntryScripts;
}

/**
 * The workerd executables that the installed wrangler ships.
 *
 * The local API is answered by a workerd process, and the kernel keeps the
 * executable of a running process in /proc/<pid>/exe: a process cannot point
 * that entry at another file, it can only run another file. The expected
 * executables are derived from the manifests of the installed packages -
 * wrangler depends on workerd, workerd depends on the platform packages, and
 * the native binary lives inside the platform package.
 */
export function installedWorkerdExecutables() {
  if (cachedWorkerdExecutables) return cachedWorkerdExecutables;

  const { manifestPath: wranglerManifestPath } = wranglerManifest();
  const requireFromWrangler = createRequire(wranglerManifestPath);
  let workerdManifestPath;
  try {
    workerdManifestPath = requireFromWrangler.resolve("workerd/package.json");
  } catch {
    throw new Error(
      `Refusing to run: the workerd package that the installed wrangler depends on could not be resolved from ` +
      `${wranglerManifestPath}; install the workspace dependencies before proving which process serves the API port.`,
    );
  }

  let workerdManifest;
  try {
    workerdManifest = JSON.parse(readFileSync(workerdManifestPath, "utf8"));
  } catch {
    throw new Error(
      `Refusing to run: the manifest of the workerd package could not be read: ${workerdManifestPath}.`,
    );
  }

  const requireFromWorkerd = createRequire(workerdManifestPath);
  const executableName = process.platform === "win32" ? "workerd.exe" : "workerd";
  const executables = [];
  for (const packageName of Object.keys(workerdManifest.optionalDependencies ?? {})) {
    let platformManifestPath;
    try {
      platformManifestPath = requireFromWorkerd.resolve(`${packageName}/package.json`);
    } catch {
      // the package of another operating system
      continue;
    }
    const candidate = join(dirname(platformManifestPath), "bin", executableName);
    if (!existsSync(candidate)) continue;
    executables.push(canonicalPath(candidate));
  }

  if (executables.length === 0) {
    throw new Error(
      `Refusing to run: no workerd executable of the installed wrangler could be resolved from ` +
      `${workerdManifestPath}; reinstall the workspace dependencies before proving which process serves the API port.`,
    );
  }

  cachedWorkerdExecutables = [...new Set(executables)];
  return cachedWorkerdExecutables;
}

/** The executable of a process, or null when the operating system hides it. */
function readProcessExecutable(pid) {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
}

/** Whether the process runs on node itself. */
function isNodeProcess(pid) {
  const executable = readProcessExecutable(pid);
  if (!executable) return false;
  const name = basename(executable.replace(/ \(deleted\)$/, ""));
  return name === "node" || name === "nodejs";
}

/** Whether an argument is one of the entry scripts of the installed wrangler. */
function isInstalledWranglerScript(argument) {
  if (!isAbsolute(argument)) return false;
  return wranglerEntryScripts().includes(canonicalPath(argument));
}

/**
 * Node options that take their value as the next argument. When node is
 * started with one of them, the script path follows the value. The list holds
 * the options node accepts in that form; every other option is either a flag
 * or carries its value with an equals sign.
 */
const NODE_OPTIONS_WITH_SEPARATE_VALUE = new Set([
  "--conditions",
  "--diagnostic-dir",
  "--env-file",
  "--env-file-if-exists",
  "--experimental-loader",
  "--heapsnapshot-near-heap-limit",
  "--icu-data-dir",
  "--import",
  "--input-type",
  "--inspect-port",
  "--loader",
  "--openssl-config",
  "--require",
  "--test-name-pattern",
  "--test-reporter",
  "--test-shard",
  "--test-timeout",
  "--title",
  "--trace-event-categories",
  "--watch-path",
  "-r",
]);

/** Node options that run code instead of a script file. */
const NODE_OPTIONS_WITHOUT_SCRIPT = new Set(["--eval", "-e", "--print", "-p"]);

/**
 * The script node executes and the arguments that follow it.
 *
 * Node accepts options before the script path, so the script is not always the
 * first argument. The options are matched against the ones node documents: a
 * negation such as --no-warnings stands alone, an option that carries its
 * value with an equals sign keeps the value attached, and an option that
 * takes a separate value consumes the next argument. An option that is not
 * known leaves the script entry point unknowable, and the proof then refuses
 * instead of guessing.
 */
export function nodeScriptEntryPoint(arguments_) {
  if (!Array.isArray(arguments_) || arguments_.length < 2) return null;
  for (let index = 1; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--") {
      const script = arguments_[index + 1];
      return script ? { script, args: arguments_.slice(index + 2) } : null;
    }
    if (!argument.startsWith("-")) {
      return { script: argument, args: arguments_.slice(index + 1) };
    }
    if (argument.includes("=")) continue;
    if (NODE_OPTIONS_WITHOUT_SCRIPT.has(argument)) return null;
    if (NODE_OPTIONS_WITH_SEPARATE_VALUE.has(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith("--no-")) continue;
    return null;
  }
  return null;
}

function readProcessWorkingDirectory(pid) {
  try {
    const link = readlinkSync(`/proc/${pid}/cwd`);
    // A deleted working directory is reported with a " (deleted)" suffix and
    // cannot be used to resolve a relative path.
    return link.endsWith(" (deleted)") ? null : link;
  } catch {
    // /proc is unavailable or unreadable: fall back to lsof
  }
  const lsof = runCommand("lsof", ["-p", String(pid), "-a", "-d", "cwd", "-Fn"]);
  const name = lsof.output.split("\n").find((line) => line.startsWith("n"));
  if (!name) return null;
  const value = name.slice(1);
  return value.endsWith(" (deleted)") ? null : value;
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

/**
 * Whether the process really is the installed wrangler command line interface.
 *
 * A command line that merely mentions wrangler proves nothing: the process
 * must run node, and the script node executes must be an entry script of the
 * installed wrangler package, with every symlink resolved. An argument that
 * happens to carry such a path - the value of a --config option, for
 * instance - is not the script and proves nothing.
 */
function isWranglerDevProcess(pid, entry) {
  if (!entry.args.includes("dev")) return false;
  if (!isNodeProcess(pid)) return false;
  return isInstalledWranglerScript(entry.script);
}

function readPersistToArgument(scriptArguments) {
  for (let index = 0; index < scriptArguments.length; index += 1) {
    const argument = scriptArguments[index];
    if (argument === "--persist-to") return scriptArguments[index + 1] ?? null;
    if (argument.startsWith("--persist-to=")) return argument.slice("--persist-to=".length);
  }
  return null;
}

/** The closest ancestor that is a wrangler development process with a --persist-to. */
function findBindingAncestor(chain) {
  for (const pid of chain) {
    const entry = nodeScriptEntryPoint(readProcessArguments(pid));
    if (!entry) continue;
    if (!isWranglerDevProcess(pid, entry)) continue;
    const persistTo = readPersistToArgument(entry.args);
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
  const workerdExecutables = installedWorkerdExecutables();
  const trustedListenerPids = listenerPids.filter((pid) => {
    const executable = readProcessExecutable(pid);
    return executable !== null && workerdExecutables.includes(canonicalPath(executable));
  });
  if (trustedListenerPids.length === 0) {
    throw new Error(
      `Refusing to run: the process that answers port ${port} does not run the workerd executable that the installed ` +
      "wrangler ships, so it is not a wrangler development process and its state directory cannot be proven.",
    );
  }

  const bindings = trustedListenerPids.map((pid) => findBindingAncestor(ancestorChain(pid, table)));
  if (bindings.some((binding) => binding === null)) {
    throw new Error(
      `Refusing to run: the local API on port ${port} is not served by the installed wrangler development process, ` +
      "so its state directory cannot be proven.",
    );
  }

  const binding = selectBindingAncestor(bindings);
  const workingDirectory = readProcessWorkingDirectory(binding.pid);
  if (!workingDirectory) {
    throw new Error(
      `Refusing to run: the working directory of the wrangler process ${binding.pid} that serves port ${port} cannot be read, ` +
      `so its --persist-to (${binding.persistTo}) cannot be resolved; start the acceptance stack from a directory that still ` +
      "exists and try again.",
    );
  }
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
