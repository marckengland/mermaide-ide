import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWED_DIRTY, bundleName, countsFrom, DOCS, dirtyFiles, dirtyFromPorcelain, parseArgs, parseTarget, PLATFORM, remoteCleanupScript, remoteKillScript, remoteRunScript, scpArgs, sshArgs, summaryLine, TIMEOUT_S } from "../check-windows.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "scripts", "check-windows.mjs");
const sha = "751b5f8945f965263968c2e1ac88fa6d8950f683";
const home = "/Users/someone";
const target = { host: "mermaide@192.168.64.5", key: "/Users/someone/.ssh/mermaide_win" };

test("the target: MERMAIDE_WIN_HOST is required, and the key defaults to ~/.ssh/mermaide_win", () => {
  /** @type {string[]} */
  const looked = [];
  const exists = (/** @type {string} */ file) => (looked.push(file), true);
  assert.deepEqual(parseTarget({ env: { MERMAIDE_WIN_HOST: " mermaide@192.168.64.5 " }, home, exists }), target);
  assert.deepEqual(looked, [target.key]);
  assert.equal(parseTarget({ env: { MERMAIDE_WIN_HOST: "win-vm", MERMAIDE_WIN_KEY: "~/keys/vm" }, home, exists }).key, "/Users/someone/keys/vm");
  assert.equal(parseTarget({ env: { MERMAIDE_WIN_HOST: "win-vm", MERMAIDE_WIN_KEY: "/k/vm" }, home, exists }).key, "/k/vm");
  for (const env of [{}, { MERMAIDE_WIN_HOST: "" }, { MERMAIDE_WIN_HOST: "  " }]) {
    assert.throws(() => parseTarget({ env, home, exists }), (error) => error instanceof Error && /MERMAIDE_WIN_HOST isn't set/.test(error.message) && error.message.includes(DOCS));
  }
});

test("the target: a host that ssh would read as an option, or that carries shell characters, is refused", () => {
  const exists = () => true;
  for (const host of ["-oProxyCommand=touch /tmp/x", "mermaide@-oProxyCommand=x", "a b@host", "u@host;reboot", "u@host$(x)", "u@[::1]", "u@host:22"]) {
    assert.throws(() => parseTarget({ env: { MERMAIDE_WIN_HOST: host }, home, exists }), /isn't a user@host SSH target/, host);
  }
});

test("the target: a missing key file fails, naming the file, the ssh-keygen command, and the docs", () => {
  assert.throws(() => parseTarget({ env: { MERMAIDE_WIN_HOST: "mermaide@vm" }, home, exists: () => false }), (error) => error instanceof Error && error.message.includes(target.key) && error.message.includes("ssh-keygen -t ed25519 -f ~/.ssh/mermaide_win -N ''") && error.message.includes(DOCS));
  assert.throws(() => parseTarget({ env: { MERMAIDE_WIN_HOST: "mermaide@vm", MERMAIDE_WIN_KEY: "/nope" }, home, exists: () => false }), /\/nope doesn't exist \(MERMAIDE_WIN_KEY\)/);
});

test("check:windows takes no arguments", () => {
  assert.doesNotThrow(() => parseArgs([]));
  assert.throws(() => parseArgs(["--full"]), /takes no arguments/);
});

test("ssh and scp: array arguments, batch mode, accept-new, a connect timeout, and -- before the host", () => {
  const ssh = sshArgs(target, "exit 3");
  for (const option of ["BatchMode=yes", "StrictHostKeyChecking=accept-new", "ConnectTimeout=15", "IdentitiesOnly=yes"]) assert.equal(ssh[ssh.indexOf(option) - 1], "-o", option);
  assert.deepEqual(ssh.slice(0, 2), ["-i", target.key]);
  const dashes = ssh.indexOf("--");
  assert.equal(ssh[dashes + 1], target.host);
  assert.equal(ssh.length, dashes + 3);
  // The script travels as base64 UTF-16LE, and the exit code comes back through the default shell.
  const match = /^powershell\.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+); exit \$LASTEXITCODE$/.exec(ssh.at(-1) ?? "");
  assert.ok(match);
  assert.equal(Buffer.from(match[1] ?? "", "base64").toString("utf16le"), "exit 3");
  const scp = scpArgs(target, "/tmp/x/b.bundle", "b.bundle");
  assert.deepEqual(scp.slice(-3), ["--", "/tmp/x/b.bundle", `${target.host}:b.bundle`]);
  assert.ok(scp.includes("BatchMode=yes") && scp.includes("StrictHostKeyChecking=accept-new") && scp.includes("ConnectTimeout=15"));
});

test("the remote scripts: the commit and PID are checked before they go into a script", () => {
  assert.equal(bundleName(sha), "mermaide-check-751b5f8945f9.bundle");
  for (const bad of ["HEAD", "751b5f8", `${sha}'; Remove-Item C:\\ -Recurse; '`]) {
    assert.throws(() => remoteRunScript(bad), /Not a commit id/);
    assert.throws(() => remoteCleanupScript(bad), /Not a commit id/);
  }
  assert.throws(() => remoteKillScript(Number.NaN), /Not a PID/);
  assert.throws(() => remoteKillScript(-1), /Not a PID/);
  assert.match(remoteKillScript(4242), /taskkill\.exe \/T \/F \/PID 4242/);
  assert.match(remoteCleanupScript(sha), /Remove-Item -LiteralPath \(Join-Path \$HOME 'mermaide-check-751b5f8945f9\.bundle'\)/);
});

test("the run on the VM: its PID first, the commit detached, the keychain env, npm ci then check, and the bundle removed however it ends", () => {
  const run = remoteRunScript(sha);
  assert.match(run, /^[^\n]*\n(?:[^\n]*\n){0,12}Say "MERMAIDE_REMOTE_PID=\$PID"/);
  assert.match(run, /\$sha = '751b5f8945f965263968c2e1ac88fa6d8950f683'/);
  assert.match(run, /\$work = 'C:\\mermaide-check'/);
  assert.match(run, /'clone', '--quiet', '--no-checkout', \$bundle, \$repo/);
  assert.match(run, /'fetch', '--quiet', \$bundle, 'HEAD'/);
  assert.match(run, /'checkout', '--quiet', '--force', '--detach', \$sha/);
  assert.match(run, /\$env:MERMAIDE_TEST = '1'\n\s+\$env:MERMAIDE_KEYCHAIN = 'memory'/);
  assert.match(run, /Remove-Item Env:MERMAIDE_TEST_OS_KEYCHAIN/);
  assert.ok(run.indexOf("@('ci', '--no-audit', '--no-fund')") < run.indexOf("@('run', 'check')"));
  assert.match(run, /\} finally \{\n\s+Remove-Item -LiteralPath \$bundle -Force/);
  assert.match(run, /\nexit \$code\n$/);
  assert.equal(TIMEOUT_S, 45 * 60);
});

test("the dirty-tree check: tracked, staged, renamed, and untracked changes count, except tasks.meta.json", () => {
  assert.deepEqual(ALLOWED_DIRTY, [".kiro/specs/mermaide-ide/tasks.meta.json"]);
  const porcelain = [" M .kiro/specs/mermaide-ide/tasks.meta.json", "M  a.txt", "R  new name.txt", "old name.txt", "?? scripts/x.mjs", ""].join("\0");
  assert.deepEqual(dirtyFromPorcelain(porcelain), ["a.txt", "new name.txt", "scripts/x.mjs"]);
  assert.deepEqual(dirtyFromPorcelain(" M .kiro/specs/mermaide-ide/tasks.meta.json\0"), []);
  assert.deepEqual(dirtyFromPorcelain(""), []);
});

test("the dirty-tree check against a real repository", () => {
  const repo = mkdtempSync(join(tmpdir(), "check-windows-test-"));
  try {
    const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    mkdirSync(join(repo, ".kiro", "specs", "mermaide-ide"), { recursive: true });
    writeFileSync(join(repo, ".kiro", "specs", "mermaide-ide", "tasks.meta.json"), "{}\n");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    assert.deepEqual(dirtyFiles(repo), []);
    writeFileSync(join(repo, ".kiro", "specs", "mermaide-ide", "tasks.meta.json"), "{\"x\":1}\n");
    assert.deepEqual(dirtyFiles(repo), []);
    writeFileSync(join(repo, "a.txt"), "b\n");
    writeFileSync(join(repo, "new.txt"), "n\n");
    assert.deepEqual(dirtyFiles(repo).sort(), ["a.txt", "new.txt"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("run without MERMAIDE_WIN_HOST, it fails before doing anything and points to the docs", () => {
  const env = { ...process.env };
  delete env.MERMAIDE_WIN_HOST;
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", env });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /MERMAIDE_WIN_HOST isn't set/);
  assert.ok(result.stderr.includes(DOCS));
  assert.equal(result.stdout, "");
});

test("the counts and the summary line", () => {
  const output = [
    "\u001b[32mℹ tests 12\u001b[0m",
    "ℹ pass 11",
    "ℹ fail 1",
    "      Tests  3141 passed | 12 skipped (3153)",
    "",
    "check summary (win32, Node 24.21.0)",
    "step         result  time",
    "-----------  ------  --------",
    "typecheck    pass    20.1s",
    "test         FAIL    1m 02s",
    "build:core   skip    not run",
    "-----------  ------  --------",
    "total        FAIL    1m 22s",
  ].join("\r\n");
  assert.deepEqual(countsFrom(output), { steps: { pass: 1, fail: 1, skip: 1 }, vitest: "3141 passed | 12 skipped (3153)", nodeTest: { pass: 11, fail: 1 } });
  assert.equal(summaryLine({ sha, code: 1, output, log: "/tmp/l.log" }), `check:windows ${sha} on ${PLATFORM}: FAIL (exit 1). steps 1 pass, 1 fail, 1 skip; vitest 3141 passed | 12 skipped (3153); node:test 11 pass, 1 fail. Log: /tmp/l.log`);
  assert.equal(summaryLine({ sha, code: 124, output: "", log: "/tmp/l.log", timedOut: true }), `check:windows ${sha} on ${PLATFORM}: TIMED OUT after 45 min. No check summary in the output. Log: /tmp/l.log`);
  assert.equal(PLATFORM, "Windows arm64 (UTM VM, check:windows)");
});

test("package.json runs it as check:windows", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts["check:windows"], "node scripts/check-windows.mjs");
});
