import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FAST_STEPS, formatDuration, ideInputs, KEYCHAIN_ENV, LINUX_INNER, LINUX_OUTER, LINUX_TESTS, linuxDockerArgs, parseArgs, probeCounts, rosettaVerdict, summaryTable, X64_STEP_NAME, X64_TIMEOUT_S } from "../check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("nothing check runs reaches the OS keychain: its steps, the Linux run, and the app verify:ide starts", () => {
  assert.deepEqual(KEYCHAIN_ENV, { MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" });
  assert.match(LINUX_INNER, /export MERMAIDE_TEST=1 MERMAIDE_KEYCHAIN=memory/);
  // The real-keychain tests run in the container only against the container's own GNOME Keyring.
  assert.match(LINUX_TESTS, /if printf '\\n' \| gnome-keyring-daemon[^\n]*; then\n\s+export MERMAIDE_TEST_OS_KEYCHAIN=1/);
  const verify = readFileSync(join(root, "build", "scripts", "verify-build.mjs"), "utf8");
  assert.match(verify, /MERMAIDE_TEST: "1",\s+MERMAIDE_KEYCHAIN: "memory",\s+\};/);
  assert.match(verify, /spawn\(executable, \[\.\.\.common, \.\.\.keychainSwitches,/);
  assert.match(verify, /keychainSwitches = \["--use-inmemory-secretstorage", "--use-mock-keychain"\]/);
  assert.deepEqual(probeCounts("refused pid=1 service=\"Mermaide\"\n"), { loads: 0, refused: 1 });
  assert.deepEqual(probeCounts("load pid=2 service=\"Mermaide\"\nrefused pid=3 service=\"x\"\n"), { loads: 1, refused: 1 });
});

test("prepare installs nothing outside a git checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "prepare-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, ".githooks"));
    copyFileSync(join(root, "scripts", "install-hooks.mjs"), join(dir, "scripts", "install-hooks.mjs"));
    const result = spawnSync(process.execPath, [join(dir, "scripts", "install-hooks.mjs")], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flags parse, and an unknown one is an error", () => {
  assert.deepEqual(parseArgs([]), { keepGoing: false, mode: "fast", ide: "auto", x64: true });
  assert.deepEqual(parseArgs(["--full", "--keep-going", "--no-ide"]), { keepGoing: true, mode: "full", ide: "skip", x64: true });
  assert.equal(parseArgs(["--full", "--ide"]).ide, "force");
  assert.deepEqual(parseArgs(["--linux", "--no-x64", "--keep-going"]), { keepGoing: true, mode: "linux", ide: "auto", x64: false });
  assert.throws(() => parseArgs(["--fast"]), /Unknown option: --fast.*--linux.*--no-x64/);
  // check:full is macOS only now: the Docker runs are check:linux's, and each flag belongs to one mode.
  assert.throws(() => parseArgs(["--no-linux"]), /Unknown option: --no-linux/);
  assert.throws(() => parseArgs(["--full", "--linux"]), /separate runs/);
  assert.throws(() => parseArgs(["--full", "--no-x64"]), /--no-x64 is for check:linux/);
  assert.throws(() => parseArgs(["--linux", "--no-ide"]), /--no-ide are for check:full/);
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  assert.equal(scripts["check:full"], "node scripts/check.mjs --full");
  assert.equal(scripts["check:linux"], "node scripts/check.mjs --linux");
});

test("the x86_64 run: its own named container, platform, and npm cache, with a hard limit", () => {
  const args = linuxDockerArgs({ name: "mermaide-check-amd64-42", platform: "linux/amd64", cacheVolume: "mermaide-check-npm-cache-amd64", timeoutS: X64_TIMEOUT_S - 60, root: "/repo", image: "node:24.21.0-bookworm" });
  assert.deepEqual(args.slice(0, 7), ["run", "--rm", "--name", "mermaide-check-amd64-42", "--platform", "linux/amd64", "--privileged"]);
  assert.ok(args.includes("--init"));
  assert.ok(args.includes("mermaide-check-npm-cache-amd64:/home/node/.npm"));
  assert.ok(args.includes("/repo:/src:ro"));
  assert.deepEqual(args.slice(args.indexOf("node:24.21.0-bookworm") + 1, -2), ["timeout", "--kill-after=30", "1740", "sh"]);
  assert.equal(X64_TIMEOUT_S, 1800);
  // The arm64 run keeps the image's platform and its own cache.
  const arm = linuxDockerArgs({ name: "mermaide-check-arm64-42", cacheVolume: "mermaide-check-npm-cache", timeoutS: 600, root: "/repo" });
  assert.ok(!arm.includes("--platform"));
  assert.ok(arm.includes("mermaide-check-npm-cache:/home/node/.npm"));
  assert.equal(X64_STEP_NAME, "test:core (Linux x86_64, Docker + Rosetta)");
});

test("Rosetta is told apart from QEMU and from Docker that can't run amd64", () => {
  const probe = (stdout, status = 0, stderr = "") => rosettaVerdict({ status, timedOut: false, stdout, stderr });
  assert.deepEqual(probe("x86_64\n3\n"), { rosetta: true });
  assert.match(/** @type {{ reason: string }} */ (probe("x86_64\n0\n")).reason, /QEMU, not Rosetta.*Use Rosetta for x86_64\/amd64 emulation/);
  assert.match(/** @type {{ reason: string }} */ (probe("aarch64\n0\n")).reason, /reports aarch64/);
  assert.match(/** @type {{ reason: string }} */ (probe("", 125, "exec format error\n")).reason, /can't run a linux\/amd64 container here \(exec format error\)/);
  assert.match(/** @type {{ reason: string }} */ (rosettaVerdict({ status: null, timedOut: true, stdout: "", stderr: "" })).reason, /didn't finish/);
});

test("the fast suite runs the agreed steps in order", () => {
  assert.deepEqual(
    FAST_STEPS.map((step) => step.join(" ")),
    ["check:apis", "typecheck", "catalog:build", "test:core --maxWorkers=6", "test", "build:core", "build:extension", "check:ported", "check:deps", "check:licenses", "deps:inventory --check", "schemas:build", "l10n:check", "dogfood:issues", "eval:spec", "eval:edit --gate", "eval:prompts --diff"],
  );
});

test("changes to the packaged chat and CLI handoff trigger IDE verification", () => {
  const files = ["extensions/mermaide/src/chat/composer.ts", "extensions/mermaide/webview/chat/ChatView.tsx", "extensions/mermaide/webview/shared/host.ts", "core/packages/protocol/src/webview.ts", "core/packages/cli/src/terminal-model.ts", "core/packages/cli/src/tui.ts"];
  assert.deepEqual(ideInputs(files), files);
});

test("IDE inputs include build scripts, patches, the extension manifest and the bundlers", () => {
  const files = ["build/patches/00-brand.patch", "build/scripts/bundle-core.mjs", "extensions/mermaide/package.json", "extensions/mermaide/build.mjs", "core/build.mjs", "core/packages/sandbox/native/landlock-helper.c", "extensions/mermaide/src/chat.ts", "core/packages/engine/src/loop.ts", "core/packages/sandbox/src/landlock.ts", "docs/build.md", "scripts/build-schemas.mjs"];
  assert.deepEqual(ideInputs(files), files.slice(0, 6));
});

test("the Linux run builds the Landlock helper for both targets, natively and with a cross compiler, and requires it", () => {
  assert.match(LINUX_OUTER, /arm64\) cross="gcc-x86-64-linux-gnu libc6-dev-amd64-cross"/);
  assert.match(LINUX_OUTER, /amd64\) cross="gcc-aarch64-linux-gnu libc6-dev-arm64-cross"/);
  assert.match(LINUX_INNER, /MERMAIDE_LANDLOCK_REQUIRED=1/);
  assert.match(LINUX_INNER, /MERMAIDE_LANDLOCK_TARGETS=all npm run build:core/);
  assert.ok(LINUX_INNER.indexOf("build:core") < LINUX_INNER.indexOf("dbus-run-session"), "the helper is built before the tests run");
});

test("the summary lists each step's result and time, and a failure fails the total", () => {
  const table = summaryTable([
    { name: "typecheck", ok: true, ms: 8_700 },
    { name: "test:core", ok: false, ms: 95_000 },
    { name: "build:core", ok: true, ms: 0, skipped: "not run" },
  ]);
  assert.match(table, /typecheck\s+pass\s+8\.7s/);
  assert.match(table, /test:core\s+FAIL\s+1m 35s/);
  assert.match(table, /build:core\s+skip\s+not run/);
  assert.match(table, /total\s+FAIL\s+1m 44s/);
  assert.equal(formatDuration(59_940), "59.9s");
});

/** A clone with the real pre-push hook and DCO script, whose `check` scripts just say they ran. */
function repoWithHook(dir) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", SKIP_CHECKS: "" };
  // A test started by a real hook must create its fixtures outside the caller's Git context.
  const localVars = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  for (const name of localVars.trim().split("\n")) delete env[name];
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env, stdio: "pipe" });
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(dir, "init", "-q", "-b", "main", work);
  for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"], ["commit.gpgsign", "false"], ["core.hooksPath", ".githooks"]]) git(work, "config", key, value);
  mkdirSync(join(work, ".githooks"));
  mkdirSync(join(work, "scripts"));
  copyFileSync(join(root, ".githooks", "pre-push"), join(work, ".githooks", "pre-push"));
  chmodSync(join(work, ".githooks", "pre-push"), 0o755);
  copyFileSync(join(root, "scripts", "check-dco.mjs"), join(work, "scripts", "check-dco.mjs"));
  const say = (word) => `node -e "console.log('${word} ran')"`;
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "t", private: true, scripts: { check: say("check"), "check:full": say("full"), "check:linux": say("linux"), "check:windows": say("windows") } }));
  git(work, "add", ".");
  git(work, "commit", "-q", "-s", "-m", "base");
  git(work, "remote", "add", "origin", remote);
  git(work, "push", "-q", "origin", "main");
  const commit = (message, signed) => {
    writeFileSync(join(work, `${message}.txt`), message);
    git(work, "add", ".");
    git(work, "commit", "-q", ...(signed ? ["-s"] : []), "-m", message);
  };
  const push = (ref, extraEnv = {}) => {
    const result = spawnSync("git", ["push", "origin", ref], { cwd: work, encoding: "utf8", env: { ...env, ...extraEnv } });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
  };
  return { commit, push, work, git, env };
}

test("pre-push validation in a linked worktree isolates nested Git repositories", { skip: process.platform === "win32" && "the hook runs under Git's sh" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "prepush-linked-"));
  try {
    const { work, git, env } = repoWithHook(dir);
    const linked = join(dir, "linked"), bin = join(dir, "bin"), nested = join(dir, "nested.git");
    git(work, "worktree", "add", "-b", "topic", linked);
    git(linked, "commit", "--allow-empty", "-s", "-m", "linked change");
    mkdirSync(bin);
    mkdirSync(nested);
    writeFileSync(join(bin, "npm"), `#!/bin/sh
set -eu
git -C "$NESTED_FIXTURE" init --bare -q
git -C "$NESTED_FIXTURE" config --local fixture.owner nested
echo "validation: $*"
`, { mode: 0o755 });
    const config = join(work, ".git", "config");
    const original = readFileSync(config, "utf8");
    for (const [branch, check] of [["topic", "check"], ["main", "check:full"]]) {
      const push = spawnSync("git", ["push", "origin", `HEAD:refs/heads/${branch}`], {
        cwd: linked, encoding: "utf8", env: { ...env, PATH: `${bin}:${env.PATH}`, NESTED_FIXTURE: nested },
      });
      assert.equal(readFileSync(config, "utf8"), original, "nested Git must leave the parent repository config intact");
      assert.equal(push.status, 0, push.stderr);
      assert.match(push.stdout, /DCO check passed: 1 commits checked/);
      assert.ok(push.stdout.split("\n").includes(`validation: run ${check}`));
      assert.equal(git(nested, "config", "--local", "fixture.owner").trim(), "nested");
      assert.equal(git(nested, "rev-parse", "--is-bare-repository").trim(), "true");
      assert.equal(git(linked, "status", "--porcelain"), "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pre-push hook: DCO on every pushed commit, check on a branch, check:full on main, never Linux or Windows, SKIP_CHECKS", { skip: process.platform === "win32" && "the hook runs under Git's sh" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "prepush-"));
  try {
    const repo = repoWithHook(dir);
    repo.commit("signed", true);
    const branch = repo.push("HEAD:refs/heads/topic");
    assert.equal(branch.code, 0, branch.out);
    assert.match(branch.out, /DCO check passed: 1 commits checked/);
    assert.match(branch.out, /check ran/);
    assert.doesNotMatch(branch.out, /full ran/);

    const main = repo.push("main");
    assert.equal(main.code, 0, main.out);
    assert.match(main.out, /full ran/);
    for (const out of [branch.out, main.out]) assert.doesNotMatch(out, /linux ran|windows ran/);

    repo.commit("unsigned", false);
    const rejected = repo.push("main");
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.out, /no Signed-off-by trailer/);
    assert.doesNotMatch(rejected.out, /full ran/);

    const skipped = repo.push("main", { SKIP_CHECKS: "1" });
    assert.equal(skipped.code, 0, skipped.out);
    assert.match(skipped.out, /SKIP_CHECKS=1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
