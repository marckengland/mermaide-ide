import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dcoProblem, parseGitLog, signOffs } from "../check-dco.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "check-dco.mjs");
const commit = (message, overrides = {}) => ({ sha: "abc", authorName: "Ada", authorEmail: "ada@example.com", parents: 1, message, ...overrides });

test("a matching sign-off passes, case-insensitively on email", () => {
  assert.equal(dcoProblem(commit("Fix\n\nSigned-off-by: Ada <ADA@example.com>")), undefined);
});

test("a missing sign-off fails", () => {
  assert.equal(dcoProblem(commit("Fix the bug")), "no Signed-off-by trailer");
});

test("a sign-off by someone else fails", () => {
  assert.equal(dcoProblem(commit("Fix\n\nSigned-off-by: Bob <bob@example.com>")), "no Signed-off-by trailer for the author <ada@example.com>");
});

test("merge commits are exempt", () => {
  assert.equal(dcoProblem(commit("Merge branch", { parents: 2 })), undefined);
});

test("trailers are parsed from anywhere in the message", () => {
  assert.deepEqual(signOffs("a\nSigned-off-by: A <a@x>\nsigned-off-by:  B B  <b@y>  \n"), [
    { name: "A", email: "a@x" },
    { name: "B B", email: "b@y" },
  ]);
});

test("git log records are split into commits", () => {
  const log = "s1\u001fAda\u001fada@x\u001fp1\u001fmsg one\n\u001e\ns2\u001fBob\u001fbob@x\u001fp1 p2\u001fmerge\n\u001e\n";
  assert.deepEqual(parseGitLog(log).map((c) => [c.sha, c.parents]), [["s1", 1], ["s2", 2]]);
});

test("the CLI fails on an unsigned commit and passes on a signed one, in a real repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "dco-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Ada");
    git("config", "user.email", "ada@example.com");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(dir, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();

    writeFileSync(join(dir, "b.txt"), "b");
    git("add", "b.txt");
    git("commit", "-q", "-s", "-m", "signed");
    const run = () => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [script, `${base}..HEAD`], { cwd: dir, encoding: "utf8", stdio: "pipe" }) };
      } catch (error) {
        return { code: error.status, out: String(error.stderr) };
      }
    };
    assert.equal(run().code, 0);

    writeFileSync(join(dir, "c.txt"), "c");
    git("add", "c.txt");
    git("commit", "-q", "-m", "unsigned");
    const failed = run();
    assert.equal(failed.code, 1);
    assert.match(failed.out, /no Signed-off-by trailer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
