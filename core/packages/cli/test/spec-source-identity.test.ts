import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "source-identity-"))); directories.push(dir);
  const workspace = join(dir, "ws"); mkdirSync(join(workspace, ".kiro/specs/demo"), { recursive: true });
  writeFileSync(join(workspace, "source.ts"), "export const value = 1;\n");
  writeFileSync(join(workspace, ".kiro/specs/demo/tasks.md"), "- [ ] 1. Write value\n");
  return { dir, workspace };
}

it("keeps receipt and checkbox writes current", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const before = await source.capture();
  writeFileSync(join(workspace, ".kiro/specs/demo/spec.json"), '{"runs":{"1":[]}}');
  writeFileSync(join(workspace, ".kiro/specs/demo/tasks.md"), "- [x] 1. Write value\n");
  expect(await source.capture()).toEqual(before);
  expect(before.complete).toBe(true);
});

it("invalidates untracked and same-HEAD edits", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const first = await source.capture();
  writeFileSync(join(workspace, "new.test.ts"), "untracked");
  const second = await source.capture();
  expect(second.contentSha256).not.toBe(first.contentSha256);
  writeFileSync(join(workspace, "source.ts"), "export const value = 2;\n");
  expect((await source.capture()).contentSha256).not.toBe(second.contentSha256);
});

it("bounds scans and never reads denied files or outside symlinks", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { dir, workspace } = fixture();
  writeFileSync(join(dir, "secret"), "outside"); symlinkSync(join(dir, "secret"), join(workspace, "outside"));
  writeFileSync(join(workspace, "denied"), "secret");
  const admitted: string[] = [];
  const source = createSpecSourceIdentity({ workspace, readAccess: (absolute) => { admitted.push(absolute); return { allowed: !absolute.endsWith("denied") }; }, maxFiles: 1 });
  expect((await source.capture()).complete).toBe(false);
  const safe = createSpecSourceIdentity({ workspace, readAccess: (absolute) => ({ allowed: !absolute.endsWith("denied") }) });
  const before = await safe.capture();
  writeFileSync(join(dir, "secret"), "changed outside"); writeFileSync(join(workspace, "denied"), "changed denied");
  expect(await safe.capture()).toEqual(before);
  expect(admitted.every((file) => file.startsWith(workspace))).toBe(true);
});

it("invalidates executable mode changes and reports byte limits", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const before = await source.capture();
  chmodSync(join(workspace, "source.ts"), 0o755);
  expect((await source.capture()).contentSha256).not.toBe(before.contentSha256);
  expect((await createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }), maxBytes: 1 }).capture()).complete).toBe(false);
});

it("keeps spec execution configuration in the checked identity", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  const file = join(workspace, ".kiro/specs/demo/spec.json");
  writeFileSync(file, JSON.stringify({ version: 1, phase: "executing", maxAttempts: 3, runs: {} }));
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const before = await source.capture();
  writeFileSync(file, JSON.stringify({ version: 1, phase: "done", maxAttempts: 3, runs: { "1": [] } }));
  expect(await source.capture()).toEqual(before);
  writeFileSync(file, JSON.stringify({ version: 1, phase: "done", maxAttempts: 4, runs: { "1": [] } }));
  expect((await source.capture()).contentSha256).not.toBe(before.contentSha256);
});
import { execFileSync } from "node:child_process";

it("includes stable tracked deletions and untracked files in a git workspace", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  execFileSync("git", ["add", "source.ts"], { cwd: workspace });
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const before = await source.capture();
  rmSync(join(workspace, "source.ts"));
  const deleted = await source.capture();
  expect(deleted.complete).toBe(true);
  expect(deleted.contentSha256).not.toBe(before.contentSha256);
  writeFileSync(join(workspace, "new.ts"), "untracked source");
  expect((await source.capture()).contentSha256).not.toBe(deleted.contentSha256);
});

it.skipIf(process.platform === "win32")("captures tracked links to admitted files and invalidates a retargeted link or edited file", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  const link = join(workspace, "entry.ts");
  const original = "export const value = 1;\n";
  writeFileSync(join(workspace, "other.ts"), original);
  symlinkSync("source.ts", link);
  mkdirSync(join(workspace, "nested"));
  writeFileSync(join(workspace, "nested", "value.ts"), original);
  symlinkSync("nested", join(workspace, "modules"), "dir");
  execFileSync("git", ["add", "entry.ts", "source.ts", "other.ts", "modules", "nested/value.ts"], { cwd: workspace });
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const first = await source.capture();
  expect(first.complete).toBe(true);
  expect(await source.capture()).toEqual(first);

  rmSync(link);
  symlinkSync("other.ts", link);
  const second = await source.capture();
  expect(second.complete).toBe(true);
  expect(second.contentSha256).not.toBe(first.contentSha256);
  writeFileSync(join(workspace, "modules", "value.ts"), "export const value = 2;\n");
  expect((await source.capture()).contentSha256).not.toBe(second.contentSha256);
});

it("omits managed archives and refuses a managed directory covering the workspace", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  const archive = join(workspace, "archive"); mkdirSync(archive);
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }), managedDirectories: [archive] });
  const before = await source.capture();
  writeFileSync(join(archive, "receipt.json"), "managed evidence");
  expect(await source.capture()).toEqual(before);
  const covered = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }), managedDirectories: [workspace] });
  expect((await covered.capture()).complete).toBe(false);
});

it("includes a tracked source even when a search ignore rule matches it", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  writeFileSync(join(workspace, ".gitignore"), "source.ts\n");
  execFileSync("git", ["add", "--force", "source.ts"], { cwd: workspace });
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }), ignored: (file) => file.endsWith("source.ts") });
  const before = await source.capture();
  writeFileSync(join(workspace, "source.ts"), "changed tracked source\n");
  const after = await source.capture();
  expect(before.complete).toBe(true);
  expect(after.complete).toBe(true);
  expect(after.contentSha256).not.toBe(before.contentSha256);
});

it.skipIf(process.platform === "win32")("never executes a repository-configured Git fsmonitor during source capture", async () => {
  const { createSpecSourceIdentity } = await import("../src/spec-source-identity.ts");
  const { workspace } = fixture();
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  execFileSync("git", ["add", "source.ts"], { cwd: workspace });
  const monitor = join(workspace, "monitor.sh");
  writeFileSync(monitor, "#!/bin/sh\nprintf invoked > \"$0.probe\"\nprintf 'token\\0'\n");
  chmodSync(monitor, 0o755);
  execFileSync("git", ["config", "core.fsmonitor", monitor], { cwd: workspace });
  const source = createSpecSourceIdentity({ workspace, readAccess: () => ({ allowed: true }) });
  const captured = await source.capture();
  expect(existsSync(`${monitor}.probe`)).toBe(false);
  expect(captured.complete).toBe(true);
});
