#!/usr/bin/env node
// Local verification, in place of CI on every push (PR CI returns at v1).
//
//   npm run check        the fast suite: typecheck, tests, bundles, and the repo's policy checks
//   npm run check:full   check, plus the webview checks and (when the IDE's inputs changed against
//                        origin/main) build:ide + verify:ide. macOS only: nothing runs in Docker
//   npm run check:linux  the Core suite on Linux in Docker: arm64, then x86_64 under Rosetta
//                        (optional evidence; Linux is in tasks.md's Platform backlog)
//
// Under a Node whose major isn't .nvmrc's, it re-runs itself under a matching one (see
// decideNode below), or fails when there's none.
//
// Flags: --keep-going  run every step even after one fails
//        --full        what check:full passes
//        --linux       what check:linux passes
//        --ide         always build and verify the IDE (check:full)
//        --no-ide      never build the IDE (check:full)
//        --no-x64      skip the Linux x86_64 run (Docker + Rosetta) (check:linux)
//
// The x86_64 run is skipped, with the reason, when Docker has no Rosetta for amd64 (under QEMU
// the suite takes close to an hour, or hangs); MERMAIDE_REQUIRE_X64=1 makes that a failure.
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The Linux image: Node pinned like .nvmrc, on the Debian release Code-OSS's Linux build targets. */
export const LINUX_IMAGE = process.env.MERMAIDE_DOCKER_IMAGE ?? "node:24.21.0-bookworm";
/** The Linux run's limit, inside the container: install, npm ci, and the Core suite take a few minutes. */
const LINUX_TIMEOUT_S = 600;
/**
 * The x86_64 run's hard wall-clock limit, from the host: Rosetta translates every x86_64
 * instruction, so it's slower than the arm64 run. Past it, the container is killed.
 */
export const X64_TIMEOUT_S = 1800;
/** How long the Rosetta probe (a first pull of the amd64 image included) may take. */
const X64_PROBE_TIMEOUT_S = 600;
/** The x86_64 run's step name. */
export const X64_STEP_NAME = "test:core (Linux x86_64, Docker + Rosetta)";

/**
 * @typedef {{ keepGoing: boolean, mode: "fast" | "full" | "linux", ide: "auto" | "force" | "skip", x64: boolean }} Options
 * @typedef {{ name: string, run: () => number | { skipped: string } }} Step
 * @typedef {{ name: string, ok: boolean, ms: number, skipped?: string }} Result
 */

/**
 * @param {readonly string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const options = { keepGoing: false, mode: "fast", ide: "auto", x64: true };
  /** @type {Set<string>} */
  const modes = new Set();
  for (const arg of argv) {
    if (arg === "--keep-going") options.keepGoing = true;
    else if (arg === "--full" || arg === "--linux") modes.add(arg);
    else if (arg === "--ide") options.ide = "force";
    else if (arg === "--no-ide") options.ide = "skip";
    else if (arg === "--no-x64") options.x64 = false;
    else throw new Error(`Unknown option: ${arg}. Options: --keep-going, --full, --linux, --ide, --no-ide, --no-x64`);
  }
  if (modes.size > 1) throw new Error("--full and --linux are separate runs (check:full and check:linux); pass one.");
  if (modes.has("--full")) options.mode = "full";
  if (modes.has("--linux")) options.mode = "linux";
  if (options.ide !== "auto" && options.mode !== "full") throw new Error("--ide and --no-ide are for check:full (--full).");
  if (!options.x64 && options.mode !== "linux") throw new Error("--no-x64 is for check:linux (--linux).");
  return options;
}

/** The fast suite, in order: each is an npm script and its arguments. */
export const FAST_STEPS = /** @type {const} */ ([
  ["check:apis"],
  ["typecheck"],
  ["catalog:build"],
  ["test:core", "--maxWorkers=6"],
  ["test"],
  ["build:core"],
  ["build:extension"],
  ["check:ported"],
  ["check:deps"],
  ["check:licenses"],
  ["deps:inventory", "--check"],
  ["schemas:build"],
  ["l10n:check"],
  ["dogfood:issues"],
  ["eval:spec"],
  ["eval:edit", "--gate"],
  ["eval:prompts", "--diff"],
]);

/** Change only suite concurrency on a busy host; every check and assertion still runs.
 * @param {Record<string, string | undefined>} env
 * @returns {readonly (readonly string[])[]}
 */
export function configuredFastSteps(env) {
  const value = env.MERMAIDE_CHECK_WORKERS;
  if (value === undefined) return FAST_STEPS;
  if (!/^[1-6]$/.test(value)) throw new Error("MERMAIDE_CHECK_WORKERS must be an integer from 1 to 6.");
  return FAST_STEPS.map(step => step[0] === "test:core" ? ["test:core", `--maxWorkers=${value}`] : step);
}

/** Paths whose changes mean the IDE build has to be rebuilt and verified. */
const IDE_INPUTS = [
  /^build\//, // the build scripts, the patch set, product.json, the Code-OSS pin
  /^extensions\/mermaide\/package\.json$/,
  /^extensions\/mermaide\/build\.mjs$/, // the built-in extension's bundler
  /^extensions\/mermaide\/(src|webview)\/chat\//,
  /^extensions\/mermaide\/webview\/shared\/host\.ts$/,
  /^core\/packages\/protocol\/src\/webview\.ts$/,
  /^core\/packages\/cli\/src\/(terminal-[^/]+|tui)\.tsx?$/,
  /^core\/build\.mjs$/, // the Core's bundler (bundled into the app by build/scripts/bundle-core.mjs)
  /^core\/packages\/sandbox\/native\//, // the Landlock helper and its build (shipped in Linux apps)
];

/**
 * @param {readonly string[]} files repository-relative paths, with forward slashes
 * @returns {string[]} the ones that are IDE build inputs
 */
export function ideInputs(files) {
  return files.filter((file) => IDE_INPUTS.some((pattern) => pattern.test(file)));
}

/**
 * @param {number} ms
 */
export function formatDuration(ms) {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

/**
 * @param {readonly Result[]} results
 * @returns {string}
 */
export function summaryTable(results) {
  const status = (/** @type {Result} */ result) => (result.skipped ? "skip" : result.ok ? "pass" : "FAIL");
  const width = Math.max(4, ...results.map((result) => result.name.length));
  const lines = [`${"step".padEnd(width)}  result  time`, `${"-".repeat(width)}  ------  --------`];
  for (const result of results) {
    const time = result.skipped ? result.skipped : formatDuration(result.ms);
    lines.push(`${result.name.padEnd(width)}  ${status(result).padEnd(6)}  ${time}`);
  }
  const total = results.reduce((sum, result) => sum + result.ms, 0);
  lines.push(`${"-".repeat(width)}  ------  --------`, `${"total".padEnd(width)}  ${(results.every((result) => result.ok) ? "pass" : "FAIL").padEnd(6)}  ${formatDuration(total)}`);
  return lines.join("\n");
}

/**
 * Set for every step, so nothing `check` runs touches the developer's OS keychain: a Core any
 * step starts keeps secrets in memory, and refuses the OS store (see core/packages/keychain).
 * vitest.config.ts and the tests' spawn helpers set the same two; this covers everything else.
 */
export const KEYCHAIN_ENV = /** @type {const} */ ({ MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" });

/**
 * The script the Linux container runs as root: tools, then a copy of the repo that leaves the
 * host's (macOS) node_modules alone, then the inner script as the unprivileged `node` user.
 */
export const LINUX_OUTER = String.raw`set -eu
# The other architecture's cross compiler, so build:core builds the Landlock helper for both
# Linux targets (task 3.8; the image's own gcc builds this one). The helper built for the other
# architecture isn't run here.
case "$(dpkg --print-architecture)" in
  arm64) cross="gcc-x86-64-linux-gnu libc6-dev-amd64-cross" ;;
  amd64) cross="gcc-aarch64-linux-gnu libc6-dev-arm64-cross" ;;
  *) cross="" ;;
esac
echo "[linux] installing sandbox, keyring, SSH, and port-inspection tools, plus $cross"
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap python3 gnome-keyring dbus openssh-server iproute2 $cross >/dev/null
mkdir -p /work /home/node/.npm /run/sshd
chown node:node /work
chown -R node:node /home/node/.npm
# OpenSSH's loopback fixture disables password authentication and uses a test key.
# On Debian an account whose shadow entry starts with ! cannot use even that key.
usermod -p '*' node
tar -C /src --exclude=node_modules --exclude=.git --exclude=dist --exclude=./build/output --exclude=./build/upstream --exclude=graphify-out --exclude=.DS_Store -cf - . | su node -c "tar -C /work -xf -"
cd /work
echo "[linux] npm ci"
su node -c 'npm ci --no-audit --no-fund' >/dev/null
DEBIAN_FRONTEND=noninteractive node node_modules/@playwright/test/cli.js install-deps chromium >/dev/null
printf '%s\n' "$MERMAIDE_LINUX_INNER" > /tmp/inner.sh
printf '%s\n' "$MERMAIDE_LINUX_TESTS" > /tmp/tests.sh
exec su node -c "sh /tmp/inner.sh"
`;
/** Run as `node` in /work: install for Linux, build the Core (and the Landlock helpers), then the whole Core suite like CI's Linux job. */
export const LINUX_INNER = String.raw`set -eu
export MERMAIDE_TEST=1 MERMAIDE_KEYCHAIN=memory MERMAIDE_SANDBOX_REQUIRED=1 MERMAIDE_LANDLOCK_REQUIRED=1
cd /work
node node_modules/@playwright/test/cli.js install --only-shell chromium
npm run native:prepare
npm run build:native
npm run catalog:build >/dev/null
# The Landlock helper for linux-x64 and linux-arm64 (core/dist/native/), before the tests that use it.
echo "[linux] build:core"
MERMAIDE_LANDLOCK_TARGETS=all npm run build:core --silent
bwrap --version
export XDG_RUNTIME_DIR=/tmp/xdg-node
mkdir -p -m 0700 "$XDG_RUNTIME_DIR"
exec dbus-run-session -- sh /tmp/tests.sh
`;
/**
 * Run on the container's own D-Bus session. The OS-keychain tests run against GNOME Keyring only
 * when this container's own keyring daemon starts; otherwise they stay skipped, and it says so.
 */
export const LINUX_TESTS = String.raw`set -u
if printf '\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>/tmp/keyring.err; then
  export MERMAIDE_TEST_OS_KEYCHAIN=1
  echo "[linux] GNOME Keyring runs in this container: the OS-keychain tests run against it"
else
  echo "[linux] GNOME Keyring didn't start in this container ($(tail -n 1 /tmp/keyring.err)): the OS-keychain tests stay skipped"
fi
echo "[linux] vitest"
exec npx vitest run --maxWorkers=6
`;

/**
 * @param {string} probe the MERMAIDE_KEYCHAIN_PROBE file's contents
 * @returns {{ loads: number, refused: number }} attempts to load the OS store, and ones the test guard refused
 */
export function probeCounts(probe) {
  const lines = probe.split("\n").filter((line) => line !== "");
  return { loads: lines.filter((line) => line.startsWith("load ")).length, refused: lines.filter((line) => line.startsWith("refused ")).length };
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} the exit code
 */
function npm(args, env) {
  // Under `npm run`, npm_execpath is npm's own CLI: run it with this Node, so no shell is needed
  // (npm is npm.cmd on Windows).
  const execPath = process.env.npm_execpath;
  const result = execPath && /\.[cm]?js$/.test(execPath)
    ? spawnSync(process.execPath, [execPath, "run", ...args], { cwd: ROOT, stdio: "inherit", env })
    : spawnSync("npm", ["run", ...args], { cwd: ROOT, stdio: "inherit", env, shell: process.platform === "win32" });
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} script
 * @param {readonly string[]} [extra]
 * @returns {Step}
 */
const npmStep = (env, script, extra = []) => ({ name: [script, ...extra].join(" "), run: () => npm(extra.length > 0 ? [script, "--", ...extra] : [script], env) });

function dockerRunning() {
  const result = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
  return result.status === 0;
}

/**
 * The `docker run` arguments for one Linux run of the Core suite.
 * --privileged (within Docker's Linux VM): bubblewrap needs user namespaces for the sandbox
 * escape corpus (task 3.8), as in core/packages/sandbox/test/linux-docker.sh. The repo is mounted
 * read-only and copied, and node_modules is installed inside the container, so each architecture
 * builds its own native modules (better-sqlite3, node-pty). Docker's init reaps orphaned test
 * processes. The npm cache lives in a named volume
 * per architecture, so repeat runs don't download everything again. `timeout` inside the
 * container ends a hung run (the container goes with it, --rm). The keychain env is set here and
 * again in the scripts.
 * @param {{ name: string, platform?: string, cacheVolume: string, timeoutS: number, root?: string, image?: string }} input
 * @returns {string[]}
 */
export function linuxDockerArgs({ name, platform, cacheVolume, timeoutS, root = ROOT, image = LINUX_IMAGE }) {
  const keychain = Object.entries(KEYCHAIN_ENV).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  return ["run", "--rm", "--name", name, ...(platform ? ["--platform", platform] : []), "--privileged", "--init", "-v", `${root}:/src:ro`, "-v", `${cacheVolume}:/home/node/.npm`, ...keychain, "-e", "MERMAIDE_LINUX_INNER", "-e", "MERMAIDE_LINUX_TESTS", image, "timeout", "--kill-after=30", String(timeoutS), "sh", "-c", LINUX_OUTER];
}

/** Removes a container by name, bounded, and says so when it can't. */
function dockerKill(/** @type {string} */ name) {
  const kill = spawnSync("docker", ["kill", name], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  if (kill.status === 0) console.error(`Killed the container ${name}.`);
  else if (!/No such container/i.test(kill.stderr ?? "")) console.error(`docker kill ${name} failed: ${(kill.stderr ?? kill.error?.message ?? "").trim()}. Check \`docker ps -a\`.`);
}

/**
 * Runs `docker` with a hard wall-clock limit from the host: on timeout the docker client is
 * killed and so is the container (by name), since killing the client alone leaves it running.
 * @param {string[]} args
 * @param {{ name: string, timeoutS: number, env?: NodeJS.ProcessEnv, capture?: boolean }} options
 */
function dockerBounded(args, { name, timeoutS, env = process.env, capture = false }) {
  const result = spawnSync("docker", args, { stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8", env, timeout: timeoutS * 1000, killSignal: "SIGKILL" });
  const timedOut = /** @type {NodeJS.ErrnoException | undefined} */ (result.error)?.code === "ETIMEDOUT";
  if (result.error && !timedOut) console.error(result.error.message);
  if (timedOut || result.signal) dockerKill(name);
  return { status: result.status, timedOut, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** @returns {Step} */
function linuxStep() {
  return {
    name: `test:core (Linux, ${LINUX_IMAGE})`,
    run() {
      if (!dockerRunning()) {
        console.error("\nDocker isn't running, so the Core suite can't run on Linux. Start Docker to run check:linux.");
        return 1;
      }
      const name = `mermaide-check-arm64-${process.pid}`;
      const args = linuxDockerArgs({ name, cacheVolume: "mermaide-check-npm-cache", timeoutS: LINUX_TIMEOUT_S });
      // The host limit is a backstop for the container's own `timeout`.
      const result = dockerBounded(args, { name, timeoutS: LINUX_TIMEOUT_S + 120, env: { ...process.env, MERMAIDE_LINUX_INNER: LINUX_INNER, MERMAIDE_LINUX_TESTS: LINUX_TESTS } });
      if (result.timedOut || result.status === 124 || result.status === 137) console.error(`\nThe Linux run didn't finish in ${LINUX_TIMEOUT_S} s and was stopped.`);
      return result.status ?? 1;
    },
  };
}

/**
 * Whether an amd64 container runs under Rosetta, from its `uname -m` and the number of lines of
 * its own /proc/self/maps that map Rosetta (/run/rosetta/rosetta, Docker Desktop's translator).
 * @param {{ status: number | null, timedOut: boolean, stdout: string, stderr: string }} probe
 * @returns {{ rosetta: true } | { rosetta: false, reason: string }}
 */
export function rosettaVerdict(probe) {
  if (probe.timedOut) return { rosetta: false, reason: `the amd64 probe didn't finish in ${X64_PROBE_TIMEOUT_S} s` };
  const [machine = "", maps = ""] = probe.stdout.trim().split("\n").map((line) => line.trim());
  if (probe.status !== 0 || machine === "") return { rosetta: false, reason: `Docker can't run a linux/amd64 container here (${probe.stderr.trim().split("\n").at(-1) || `exit ${probe.status}`})` };
  if (machine !== "x86_64") return { rosetta: false, reason: `a linux/amd64 container reports ${machine}, not x86_64` };
  if (!(Number(maps) > 0)) return { rosetta: false, reason: "Docker runs linux/amd64 under QEMU, not Rosetta (Docker Desktop > Settings > General > \"Use Rosetta for x86_64/amd64 emulation on Apple Silicon\")" };
  return { rosetta: true };
}

/** @returns {Step} */
export function x64Step() {
  const required = process.env.MERMAIDE_REQUIRE_X64 === "1";
  /** @param {string} reason */
  const unavailable = (reason) => {
    if (required) {
      console.error(`\nThe Linux x86_64 run can't run: ${reason}. MERMAIDE_REQUIRE_X64=1 makes that a failure.`);
      return 1;
    }
    console.log(`Skipping the Linux x86_64 run: ${reason}. (MERMAIDE_REQUIRE_X64=1 makes this a failure.)`);
    return { skipped: "no Rosetta" };
  };
  return {
    name: X64_STEP_NAME,
    run() {
      if (!dockerRunning()) {
        console.error("\nDocker isn't running, so the Core suite can't run on Linux x86_64. Start Docker, or pass --no-x64 to skip this run (and say so in the task's Status).");
        return 1;
      }
      if (process.platform !== "darwin" || process.arch !== "arm64") return unavailable(`Rosetta is for Apple silicon Macs, and this is ${process.platform}-${process.arch}`);
      const probeName = `mermaide-check-amd64-probe-${process.pid}`;
      const probe = dockerBounded(["run", "--rm", "--name", probeName, "--platform", "linux/amd64", LINUX_IMAGE, "sh", "-c", "uname -m; grep -c /rosetta /proc/self/maps || true"], { name: probeName, timeoutS: X64_PROBE_TIMEOUT_S, capture: true });
      const verdict = rosettaVerdict(probe);
      if (!verdict.rosetta) return unavailable(verdict.reason);
      console.log("[x86_64] linux/amd64 runs under Rosetta");
      const name = `mermaide-check-amd64-${process.pid}`;
      // The container's own `timeout` is a little shorter, so it normally ends the run itself.
      const args = linuxDockerArgs({ name, platform: "linux/amd64", cacheVolume: "mermaide-check-npm-cache-amd64", timeoutS: X64_TIMEOUT_S - 60 });
      const result = dockerBounded(args, { name, timeoutS: X64_TIMEOUT_S, env: { ...process.env, MERMAIDE_LINUX_INNER: LINUX_INNER, MERMAIDE_LINUX_TESTS: LINUX_TESTS } });
      if (result.timedOut || result.status === 124 || result.status === 137) console.error(`\nThe Linux x86_64 run didn't finish in ${X64_TIMEOUT_S} s and was stopped.`);
      return result.status ?? 1;
    },
  };
}

/** @returns {string[] | undefined} files changed against origin/main (committed, staged, unstaged, untracked) */
function changedAgainstMain() {
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    const base = git("merge-base", "origin/main", "HEAD").trim();
    const tracked = git("diff", "--name-only", base).split("\n");
    const untracked = git("ls-files", "--others", "--exclude-standard").split("\n");
    return [...new Set([...tracked, ...untracked].filter((line) => line !== ""))];
  } catch {
    return undefined;
  }
}

// Node selection. The native modules (better-sqlite3, node-pty) are built for .nvmrc's major, so
// a run under another Node doesn't count. When another major is active (the Kiro Stop hook and
// the pre-push hook run `npm run check` with whatever `node` comes first on PATH), check finds a
// matching Node and runs itself again under it, with that Node's folder first on PATH so npm and
// every child process use it too. When there's none, it fails.

/** Set in the re-run: the Node version check switched away from (so it never switches twice). */
export const SWITCHED_FROM_ENV = "MERMAIDE_CHECK_SWITCHED_FROM";

/** @param {string} version e.g. `24.21.0` or `v24.21.0` */
export const majorOf = (version) => version.replace(/^v/, "").split(".")[0] ?? "";

/**
 * @typedef {{ source: string, file: string } | { source: string, command: string, args: string[] }} NodeCandidate
 */

/**
 * Where to look for a Node matching .nvmrc, in order: $MERMAIDE_NODE, Homebrew's node@<major>
 * (Apple silicon, then Intel), nvm's install of the exact .nvmrc version, then fnm and volta
 * (asked for the path of their Node of that version).
 * @param {{ wanted: string, env: Readonly<Record<string, string | undefined>>, home: string }} input
 * @returns {NodeCandidate[]}
 */
export function nodeCandidates({ wanted, env, home }) {
  const major = majorOf(wanted);
  const version = wanted.replace(/^v/, "");
  /** @type {NodeCandidate[]} */
  const candidates = [];
  if (env.MERMAIDE_NODE) candidates.push({ source: "MERMAIDE_NODE", file: env.MERMAIDE_NODE });
  candidates.push({ source: "Homebrew", file: `/opt/homebrew/opt/node@${major}/bin/node` });
  candidates.push({ source: "Homebrew", file: `/usr/local/opt/node@${major}/bin/node` });
  candidates.push({ source: "nvm", file: join(home, ".nvm", "versions", "node", `v${version}`, "bin", "node") });
  candidates.push({ source: "fnm", command: "fnm", args: ["exec", `--using=${version}`, "node", "-p", "process.execPath"] });
  candidates.push({ source: "volta", command: "volta", args: ["run", "--node", version, "node", "-p", "process.execPath"] });
  return candidates;
}

/**
 * @param {string} file
 * @param {readonly string[]} args
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {string | undefined} its trimmed stdout, when it ran and exited 0
 */
function output(file, args, env) {
  const result = spawnSync(file, args, { encoding: "utf8", env, timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * The first candidate that is a Node of the wanted major, found by running each one.
 * @param {{ wanted: string, candidates: readonly NodeCandidate[], env: Readonly<Record<string, string | undefined>> }} input
 * @returns {{ found: { node: string, version: string, source: string } } | { found: undefined, tried: string[] }}
 */
export function resolveNode({ wanted, candidates, env }) {
  const major = majorOf(wanted);
  /** @type {string[]} */
  const tried = [];
  for (const candidate of candidates) {
    let node;
    if ("file" in candidate) {
      if (!existsSync(candidate.file)) {
        tried.push(`${candidate.source}: ${candidate.file} doesn't exist`);
        continue;
      }
      node = candidate.file;
    } else {
      node = output(candidate.command, candidate.args, env);
      if (!node) {
        tried.push(`${candidate.source}: \`${candidate.command} ${candidate.args.join(" ")}\` didn't give a Node`);
        continue;
      }
    }
    const version = output(node, ["-p", "process.versions.node"], env);
    if (!version) tried.push(`${candidate.source}: ${node} didn't run`);
    else if (majorOf(version) !== major) tried.push(`${candidate.source}: ${node} is Node ${version}`);
    else return { found: { node, version, source: candidate.source } };
  }
  return { found: undefined, tried };
}

/**
 * The environment for the re-run: the chosen Node's folder first on PATH, npm run by that Node
 * (and its own npm when it has one), and the marker that stops a second switch.
 * @param {{ env: Readonly<Record<string, string | undefined>>, node: string, from: string }} input
 * @returns {Record<string, string | undefined>}
 */
export function switchedEnv({ env, node, from }) {
  const bin = dirname(node);
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  /** @type {Record<string, string | undefined>} */
  const next = { ...env, [pathKey]: [bin, env[pathKey]].filter(Boolean).join(delimiter), [SWITCHED_FROM_ENV]: from, npm_node_execpath: node, NODE: node };
  // Unix installs keep npm in <prefix>/lib/node_modules, Windows ones next to node.exe.
  const npmCli = [join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), join(bin, "node_modules", "npm", "bin", "npm-cli.js")].find((file) => existsSync(file));
  if (npmCli) next.npm_execpath = resolve(npmCli);
  return next;
}

/**
 * What to do about the active Node: go on, re-run under another one, or stop.
 * @param {{ wanted: string, active: string, env: Readonly<Record<string, string | undefined>>, home: string }} input
 * @returns {{ kind: "ok" } | { kind: "switch", node: string, version: string, source: string } | { kind: "fail", message: string }}
 */
export function decideNode({ wanted, active, env, home }) {
  const major = majorOf(wanted);
  if (majorOf(active) === major) return { kind: "ok" };
  if (env[SWITCHED_FROM_ENV]) return { kind: "fail", message: `check switched from Node ${env[SWITCHED_FROM_ENV]} to run under Node ${major}, but Node ${active} is running. Nothing was checked.` };
  const resolved = resolveNode({ wanted, candidates: nodeCandidates({ wanted, env, home }), env });
  if (resolved.found) return { kind: "switch", ...resolved.found };
  return {
    kind: "fail",
    message: [
      `Node ${active} is active, but this repo needs Node ${major} (.nvmrc: ${wanted}), and no Node ${major} was found. The native modules are built for Node ${major}, so results under Node ${majorOf(active)} don't count, and nothing was checked.`,
      "Looked in:",
      ...resolved.tried.map((line) => `  - ${line}`),
      `Install Node ${major} (e.g. brew install node@${major}, or nvm install ${wanted}), or set MERMAIDE_NODE to its node executable.`,
    ].join("\n"),
  };
}

/**
 * Run this script again under `node`, passing signals on, and exit with its status.
 * @param {{ node: string, env: Record<string, string | undefined> }} input
 */
function rerunUnder({ node, env }) {
  const child = spawn(node, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: process.cwd(), stdio: "inherit", env });
  /** @type {NodeJS.Signals[]} */
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`check couldn't start ${node}: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 1) : 1)));
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const wanted = readFileSync(join(ROOT, ".nvmrc"), "utf8").trim();
  const decision = decideNode({ wanted, active: process.versions.node, env: process.env, home: homedir() });
  if (decision.kind === "fail") {
    console.error(`\n\u001b[31m${decision.message}\u001b[0m`);
    process.exitCode = 1;
    return;
  }
  if (decision.kind === "switch") {
    console.log(`Node ${process.versions.node} is active, but .nvmrc wants ${wanted}: running check under Node ${decision.version} (${decision.node}, from ${decision.source}).`);
    rerunUnder({ node: decision.node, env: switchedEnv({ env: process.env, node: decision.node, from: process.versions.node }) });
    return;
  }
  const switchedFrom = process.env[SWITCHED_FROM_ENV];

  // Every attempt to load the OS keychain from a Core or test is appended to the probe file
  // (MERMAIDE_KEYCHAIN_PROBE), so the run can show it never reached the real keychain.
  const probeDir = mkdtempSync(join(tmpdir(), "mermaide-check-"));
  const probeFile = join(probeDir, "keychain-probe.log");
  const env = { ...process.env, ...KEYCHAIN_ENV, MERMAIDE_KEYCHAIN_PROBE: probeFile };
  delete env.MERMAIDE_TEST_OS_KEYCHAIN;

  /** @type {(Step | { name: string, skipped: string })[]} */
  const steps = options.mode === "linux"
    ? [linuxStep(), options.x64 ? x64Step() : { name: X64_STEP_NAME, skipped: "--no-x64" }]
    : configuredFastSteps(env).map(([script, ...extra]) => npmStep(env, script, extra));
  if (options.mode === "full") {
    steps.push(npmStep(env, "test:webviews"));
    let buildIde = options.ide === "force";
    let reason = options.ide === "skip" ? "--no-ide" : "";
    if (options.ide === "auto") {
      const changed = changedAgainstMain();
      if (!changed) {
        buildIde = true;
        console.log("Can't compare against origin/main, so the IDE is built and verified.");
      } else {
        const inputs = ideInputs(changed);
        buildIde = inputs.length > 0;
        if (buildIde) console.log(`IDE inputs changed against origin/main (${inputs.join(", ")}), so the IDE is built and verified.`);
        else reason = "no IDE inputs changed";
      }
    }
    if (buildIde) steps.push(npmStep(env, "build:ide"), npmStep(env, "verify:ide"));
    else steps.push({ name: "build:ide", skipped: reason }, { name: "verify:ide", skipped: reason });
  }

  /** @type {Result[]} */
  const results = [];
  let failed = false;
  for (const step of steps) {
    if ("skipped" in step) {
      results.push({ name: step.name, ok: true, ms: 0, skipped: step.skipped });
      continue;
    }
    if (failed && !options.keepGoing) {
      results.push({ name: step.name, ok: true, ms: 0, skipped: "not run" });
      continue;
    }
    console.log(`\n\u001b[1m> ${step.name}\u001b[0m`);
    const started = performance.now();
    const code = step.run();
    if (typeof code === "object") {
      results.push({ name: step.name, ok: true, ms: performance.now() - started, skipped: code.skipped });
      continue;
    }
    const result = { name: step.name, ok: code === 0, ms: performance.now() - started };
    results.push(result);
    if (!result.ok) failed = true;
  }
  const label = { fast: "check", full: "check:full", linux: "check:linux" }[options.mode];
  const probe = probeCounts(existsSync(probeFile) ? readFileSync(probeFile, "utf8") : "");
  rmSync(probeDir, { recursive: true, force: true });
  console.log(`\n${label} summary (${process.platform}, Node ${process.versions.node}${switchedFrom ? `, switched from Node ${switchedFrom}` : ""})\n${summaryTable(results)}`);
  console.log(`OS keychain on this machine: ${probe.loads} load(s), ${probe.refused} refused by the test guard.`);
  if (probe.loads > 0) {
    console.error(`\n${label} failed: a Core or test loaded the real OS keychain ${probe.loads} time(s). Something runs without MERMAIDE_KEYCHAIN=memory; fix that first.`);
    process.exitCode = 1;
  }
  if (failed) {
    const failures = results.filter((result) => !result.ok).map((result) => result.name);
    console.error(`\n${label} failed: ${failures.join(", ")}.${options.keepGoing ? "" : " Stopped at the first failure; --keep-going runs everything."}`);
    process.exitCode = 1;
  }
}

// Compared as real paths: Node gives the module its real path, and argv[1] may go through a symlink.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main();
