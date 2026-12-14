#!/usr/bin/env node
// `npm run check` on Windows arm64, in a local UTM VM (docs/windows-vm.md), for the commit at HEAD.
//
//   MERMAIDE_WIN_HOST=mermaide@192.168.64.5 npm run check:windows
//
// It bundles HEAD (`git bundle`), copies the bundle to the VM over SSH, fetches it into
// C:\mermaide-check\repo there (cloned the first time), checks the commit out detached, and runs
// `npm ci` and `npm run check` under the VM's Node 24 with MERMAIDE_TEST=1 and
// MERMAIDE_KEYCHAIN=memory. The output streams here and is saved to a log in /tmp. The run is
// killed on the VM, process tree and all, after 45 minutes. It exits with the VM's exit code.
//
// The evidence names a commit, so it refuses to run with uncommitted changes (other than
// tasks.meta.json, which the task runner rewrites).
//
// Env: MERMAIDE_WIN_HOST  user@host of the VM (required)
//      MERMAIDE_WIN_KEY   the SSH private key (default ~/.ssh/mermaide_win)
// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DOCS = "docs/windows-vm.md";
/** The platform name the evidence uses (.kiro/steering/verification.md). */
export const PLATFORM = "Windows arm64 (UTM VM, check:windows)";
/** The run's hard wall-clock limit: past it, the remote process tree is killed. */
export const TIMEOUT_S = 45 * 60;
/** Changes that don't count against a clean tree: the task runner rewrites this file. */
export const ALLOWED_DIRTY = /** @type {const} */ ([".kiro/specs/mermaide-ide/tasks.meta.json"]);
/** Where the repo lives on the VM. */
export const REMOTE_DIR = String.raw`C:\mermaide-check`;
/** The same keychain env `check` sets for every step (scripts/check.mjs). */
const KEYCHAIN_ENV = /** @type {const} */ ({ MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" });

/** user@host, or host: no leading "-" (it would be read as an option), no spaces or shell characters. */
const HOST_PATTERN = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The VM's SSH target, from MERMAIDE_WIN_HOST and MERMAIDE_WIN_KEY.
 * @param {{ env: Readonly<Record<string, string | undefined>>, home: string, exists?: (file: string) => boolean }} input
 * @returns {{ host: string, key: string }}
 */
export function parseTarget({ env, home, exists = existsSync }) {
  const host = env.MERMAIDE_WIN_HOST?.trim() ?? "";
  if (host === "") throw new Error(`MERMAIDE_WIN_HOST isn't set. Set it to the VM's user@address (e.g. mermaide@192.168.64.5); provision.ps1 prints it. See ${DOCS}.`);
  if (!HOST_PATTERN.test(host)) throw new Error(`MERMAIDE_WIN_HOST is "${host}", which isn't a user@host SSH target. See ${DOCS}.`);
  const rawKey = env.MERMAIDE_WIN_KEY?.trim() || "~/.ssh/mermaide_win";
  const key = rawKey === "~" || rawKey.startsWith("~/") ? join(home, rawKey.slice(2)) : resolve(rawKey);
  if (!exists(key)) throw new Error(`The SSH key ${key} doesn't exist${env.MERMAIDE_WIN_KEY ? " (MERMAIDE_WIN_KEY)" : ""}. Create it with \`ssh-keygen -t ed25519 -f ~/.ssh/mermaide_win -N ''\` and provision the VM with its .pub, or set MERMAIDE_WIN_KEY. See ${DOCS}.`);
  return { host, key };
}

/**
 * @param {readonly string[]} argv
 */
export function parseArgs(argv) {
  if (argv.length > 0) throw new Error(`check:windows takes no arguments (got ${argv.join(" ")}). It reads MERMAIDE_WIN_HOST and MERMAIDE_WIN_KEY; see ${DOCS}.`);
}

/**
 * Uncommitted changes, from `git status --porcelain=v1 -z`: tracked, staged, and untracked
 * files, less ALLOWED_DIRTY.
 * @param {string} porcelain the NUL-separated output
 * @returns {string[]} the paths
 */
export function dirtyFromPorcelain(porcelain) {
  const entries = porcelain.split("\0");
  /** @type {string[]} */
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    files.push(entry.slice(3));
    // A rename or copy is followed by its source path.
    if (/[RC]/.test(status)) i++;
  }
  return files.filter((file) => !(/** @type {readonly string[]} */ (ALLOWED_DIRTY)).includes(file));
}

/**
 * @param {string} root the repository
 * @returns {string[]} its uncommitted changes, less ALLOWED_DIRTY
 */
export function dirtyFiles(root) {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git status failed in ${root}: ${(result.stderr || result.error?.message || "").trim()}`);
  return dirtyFromPorcelain(result.stdout);
}

/**
 * The options every ssh and scp call uses: this key only, no prompts, a new host key accepted
 * once and checked after that, a bounded connect, and a dead connection noticed.
 * @param {string} key
 */
export function sshOptions(key) {
  return ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=6"];
}

/**
 * `ssh` arguments that run a PowerShell script on the VM (whose sshd shell is PowerShell,
 * per provision.ps1). The script goes as -EncodedCommand (base64 of UTF-16LE), so nothing in it
 * is parsed by a remote shell; `exit $LASTEXITCODE` passes its exit code back through the
 * default shell, which would otherwise turn any failure into 1.
 * @param {{ host: string, key: string }} target
 * @param {string} script
 */
export function sshArgs({ host, key }, script) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return [...sshOptions(key), "-T", "--", host, `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}; exit $LASTEXITCODE`];
}

/**
 * `scp` arguments that copy a file to the SSH user's home folder on the VM.
 * @param {{ host: string, key: string }} target
 * @param {string} file
 * @param {string} name its name there
 */
export function scpArgs({ host, key }, file, name) {
  return [...sshOptions(key), "-q", "--", file, `${host}:${name}`];
}

/** @param {string} sha */
function assertSha(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Not a commit id: ${sha}`);
}

/** @param {string} sha */
export const bundleName = (sha) => (assertSha(sha), `mermaide-check-${sha.slice(0, 12)}.bundle`);

/** A PowerShell single-quoted string. */
const psQuote = (/** @type {string} */ value) => `'${value.replace(/'/g, "''")}'`;

/**
 * The run on the VM. It prints its PID first (MERMAIDE_REMOTE_PID=), so a timeout can kill its
 * process tree. Native commands' stderr goes through as plain lines, and the bundle is removed
 * however it ends.
 * @param {string} sha
 */
export function remoteRunScript(sha) {
  const bundle = bundleName(sha);
  const env = Object.entries(KEYCHAIN_ENV).map(([name, value]) => `$env:${name} = ${psQuote(value)}`).join("\n  ");
  return String.raw`$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding
function Say([string]$Line) { [Console]::Out.WriteLine($Line) }
function Invoke-Native([string]$File, [string[]]$ArgList) {
  & $File @ArgList 2>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) { [Console]::Error.WriteLine($_.Exception.Message) } else { [Console]::Out.WriteLine([string]$_) }
  }
  return $LASTEXITCODE
}
Say "MERMAIDE_REMOTE_PID=$PID"
$sha = ${psQuote(sha)}
$bundle = Join-Path $HOME ${psQuote(bundle)}
$work = ${psQuote(REMOTE_DIR)}
$repo = Join-Path $work 'repo'
$code = 1
try {
  foreach ($dir in @((Join-Path $env:ProgramFiles 'nodejs'), (Join-Path $env:ProgramFiles 'Git\cmd'))) {
    if ((Test-Path $dir) -and -not (($env:Path -split ';') -contains $dir)) { $env:Path = "$dir;$env:Path" }
  }
  $node = & node.exe --version
  if ($LASTEXITCODE -ne 0 -or "$node" -notmatch '^v24\.') { throw "Node 24 isn't on PATH on the VM (node --version: $node). Run provision.ps1 again." }
  Say "[windows] $(& git.exe --version), Node $node $(& node.exe -p process.arch), $([Environment]::OSVersion.VersionString)"
  New-Item -ItemType Directory -Force -Path $work -ErrorAction Stop | Out-Null
  if (-not (Test-Path (Join-Path $repo '.git'))) {
    Say "[windows] cloning into $repo"
    if ((Invoke-Native 'git.exe' @('clone', '--quiet', '--no-checkout', $bundle, $repo)) -ne 0) { throw 'git clone failed' }
  }
  if ((Invoke-Native 'git.exe' @('-C', $repo, 'fetch', '--quiet', $bundle, 'HEAD')) -ne 0) { throw 'git fetch failed' }
  if ((Invoke-Native 'git.exe' @('-C', $repo, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--force', '--detach', $sha)) -ne 0) { throw 'git checkout failed' }
  if ((Invoke-Native 'git.exe' @('-C', $repo, 'clean', '-ffdxq')) -ne 0) { throw 'git clean failed' }
  $head = & git.exe -C $repo rev-parse HEAD
  if ("$head" -ne $sha) { throw "HEAD on the VM is $head, not $sha" }
  Say "[windows] checked out $sha in $repo"
  Set-Location -LiteralPath $repo -ErrorAction Stop
  ${env}
  Remove-Item Env:MERMAIDE_TEST_OS_KEYCHAIN -ErrorAction SilentlyContinue
  Say '[windows] npm ci'
  $code = Invoke-Native 'npm.cmd' @('ci', '--no-audit', '--no-fund')
  if ($code -eq 0) {
    Say '[windows] npm run native:prepare'
    $code = Invoke-Native 'npm.cmd' @('run', 'native:prepare')
  }
  if ($code -eq 0) {
    Say '[windows] npm run build:native'
    $code = Invoke-Native 'npm.cmd' @('run', 'build:native')
  }
  if ($code -eq 0) {
    Say '[windows] npm run check'
    $code = Invoke-Native 'npm.cmd' @('run', 'check')
  }
} catch {
  [Console]::Error.WriteLine("[windows] $($_.Exception.Message)")
  $code = 1
} finally {
  Remove-Item -LiteralPath $bundle -Force -ErrorAction SilentlyContinue
}
exit $code
`;
}

/**
 * Kills a run on the VM: its process tree, then anything still running from the checkout.
 * @param {number} pid the run's PowerShell, from its MERMAIDE_REMOTE_PID line
 */
export function remoteKillScript(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Not a PID: ${pid}`);
  return String.raw`$ErrorActionPreference = 'SilentlyContinue'
& taskkill.exe /T /F /PID ${pid} | Out-Null
Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*mermaide-check*' -or $_.ExecutablePath -like '*mermaide-check*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
exit 0
`;
}

/** @param {string} sha */
export function remoteCleanupScript(sha) {
  return `Remove-Item -LiteralPath (Join-Path $HOME ${psQuote(bundleName(sha))}) -Force -ErrorAction SilentlyContinue\nexit 0\n`;
}

/** @param {string} text */
const stripAnsi = (text) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

/**
 * The counts in a `check` run's output: its summary table's steps, vitest's Tests line, and
 * node:test's totals.
 * @param {string} output
 * @returns {{ steps?: { pass: number, fail: number, skip: number }, vitest?: string, nodeTest?: { pass: number, fail: number } }}
 */
export function countsFrom(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  /** @type {ReturnType<typeof countsFrom>} */
  const counts = {};
  const start = lines.findIndex((line) => /^check summary \(/.test(line));
  if (start !== -1) {
    const steps = { pass: 0, fail: 0, skip: 0 };
    for (const line of lines.slice(start + 3)) {
      if (/^-+\s/.test(line)) break;
      const match = /^.+?\s{2,}(pass|FAIL|skip)(?:\s|$)/.exec(line);
      if (match) steps[match[1] === "FAIL" ? "fail" : /** @type {"pass" | "skip"} */ (match[1])]++;
    }
    counts.steps = steps;
  }
  const vitest = lines.findLast((line) => /^\s*Tests\s+\d/.test(line));
  if (vitest) counts.vitest = vitest.trim().replace(/^Tests\s+/, "");
  const total = (/** @type {string} */ name) => {
    const line = lines.findLast((candidate) => new RegExp(`^\\s*(?:ℹ|#)\\s*${name}\\s+\\d+\\s*$`).test(candidate));
    return line ? Number(/\d+/.exec(line)?.[0]) : undefined;
  };
  const pass = total("pass");
  const fail = total("fail");
  if (pass !== undefined || fail !== undefined) counts.nodeTest = { pass: pass ?? 0, fail: fail ?? 0 };
  return counts;
}

/**
 * The line the evidence quotes.
 * @param {{ sha: string, code: number, output: string, log: string, timedOut?: boolean }} input
 */
export function summaryLine({ sha, code, output, log, timedOut = false }) {
  const counts = countsFrom(output);
  const parts = [];
  if (counts.steps) parts.push(`steps ${counts.steps.pass} pass, ${counts.steps.fail} fail, ${counts.steps.skip} skip`);
  if (counts.vitest) parts.push(`vitest ${counts.vitest}`);
  if (counts.nodeTest) parts.push(`node:test ${counts.nodeTest.pass} pass, ${counts.nodeTest.fail} fail`);
  const verdict = timedOut ? `TIMED OUT after ${TIMEOUT_S / 60} min` : code === 0 ? "pass" : `FAIL (exit ${code})`;
  return `check:windows ${sha} on ${PLATFORM}: ${verdict}. ${parts.length > 0 ? `${parts.join("; ")}.` : "No check summary in the output."} Log: ${log}`;
}

/**
 * @param {string} file
 * @param {readonly string[]} args
 * @param {number} timeoutMs
 */
function runBounded(file, args, timeoutMs) {
  const result = spawnSync(file, args, { stdio: ["ignore", "inherit", "inherit"], timeout: timeoutMs, killSignal: "SIGKILL" });
  if (result.error) console.error(`${file}: ${result.error.message}`);
  return result.status ?? 1;
}

async function main() {
  try {
    parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  let target;
  try {
    target = parseTarget({ env: process.env, home: homedir() });
  } catch (error) {
    console.error(`check:windows: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const dirty = dirtyFiles(ROOT);
  if (dirty.length > 0) {
    console.error(`check:windows: the tree has uncommitted changes, and the evidence names a commit. Commit or stash them first:\n${dirty.map((file) => `  ${file}`).join("\n")}`);
    return 2;
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const sha = head.stdout.trim();
  assertSha(sha);

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const log = join(process.platform === "win32" ? tmpdir() : "/tmp", `mermaide-check-windows-${sha.slice(0, 12)}-${stamp}.log`);
  const logStream = createWriteStream(log);
  const say = (/** @type {string} */ line, /** @type {NodeJS.WriteStream} */ stream = process.stdout) => {
    stream.write(`${line}\n`);
    logStream.write(`${line}\n`);
  };

  const local = mkdtempSync(join(tmpdir(), "mermaide-check-windows-"));
  const bundle = join(local, bundleName(sha));
  let output = "";
  let code = 1;
  let timedOut = false;
  try {
    say(`check:windows: ${sha} on ${target.host} (log: ${log})`);
    const created = spawnSync("git", ["bundle", "create", "--quiet", bundle, "HEAD"], { cwd: ROOT, encoding: "utf8" });
    if (created.status !== 0) throw new Error(`git bundle failed: ${created.stderr.trim()}`);
    say("> scp the bundle to the VM");
    if (runBounded("scp", scpArgs(target, bundle, bundleName(sha)), 10 * 60_000) !== 0) {
      throw new Error(`couldn't copy the bundle to ${target.host}. Is the VM running and provisioned? See ${DOCS}.`);
    }

    say("> npm ci && npm run check, on the VM");
    const child = spawn("ssh", sshArgs(target, remoteRunScript(sha)), { stdio: ["ignore", "pipe", "pipe"] });
    /** @type {number | undefined} */
    let remotePid;
    let pending = "";
    const kill = (/** @type {string} */ why) => {
      say(`\ncheck:windows: ${why}. Killing the run on the VM${remotePid ? ` (PID ${remotePid} and its tree)` : ""}.`, process.stderr);
      if (remotePid) runBounded("ssh", sshArgs(target, remoteKillScript(remotePid)), 60_000);
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill(`the run didn't finish in ${TIMEOUT_S / 60} minutes`);
    }, TIMEOUT_S * 1000);
    let interrupted = false;
    const onSignal = () => {
      if (interrupted) return;
      interrupted = true;
      kill("interrupted");
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
      const text = chunk.toString("utf8");
      process.stdout.write(text);
      logStream.write(text);
      output += text;
      if (remotePid === undefined) {
        pending += text;
        const match = /MERMAIDE_REMOTE_PID=(\d+)/.exec(pending);
        if (match) remotePid = Number(match[1]);
      }
    });
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
      process.stderr.write(chunk);
      logStream.write(chunk);
    });
    code = await new Promise((done) => {
      child.on("error", (error) => {
        say(`check:windows: ssh: ${error.message}`, process.stderr);
        done(1);
      });
      child.on("close", (status) => done(status ?? 1));
    });
    clearTimeout(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (timedOut) code = 124;
    else if (interrupted) code = 130;
    else if (code === 255) say(`check:windows: ssh to ${target.host} failed (exit 255). See ${DOCS}.`, process.stderr);
  } catch (error) {
    say(`check:windows: ${error instanceof Error ? error.message : String(error)}`, process.stderr);
    code = 1;
  } finally {
    // The run removes its bundle itself; this covers a run that was killed or never started.
    runBounded("ssh", sshArgs(target, remoteCleanupScript(sha)), 60_000);
    rmSync(local, { recursive: true, force: true });
  }
  say(`\n${summaryLine({ sha, code, output, log, timedOut })}`);
  await new Promise((done) => logStream.end(done));
  return code;
}

// Compared as real paths: Node gives the module its real path, and argv[1] may go through a symlink.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
