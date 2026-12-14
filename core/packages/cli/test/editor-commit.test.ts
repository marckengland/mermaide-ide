import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCommitMessageService } from "../src/editor-commit.ts";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), "mermaide-editor-commit-")); cleanup.push(workspace);
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
  writeFileSync(join(workspace, "code.ts"), "before\n"); git("add", "."); git("commit", "-qm", "initial");
  writeFileSync(join(workspace, "code.ts"), "STAGED fake-secret\n"); git("add", "."); writeFileSync(join(workspace, "code.ts"), "UNSTAGED\n");
  return { workspace, git };
}
describe("SCM commit-message generation", () => {
  it("uses only admitted staged bytes, redacts before generating and retains authoritative task references", async () => {
    const { workspace, git } = fixture(); const prompts: string[] = [];
    const service = createCommitMessageService({ workspace, readAllowed: () => true, redact: (text) => text.replaceAll("fake-secret", "[REDACTED]"), taskReferences: async (paths) => { expect(paths).toEqual(["code.ts"]); return ["spec task 6.4", "R35.8", "R35.9"]; }, generate: async ({ prompt }) => { prompts.push(prompt); return { text: "Improve editor integration", model: "fake/cheap" }; } });
    const result = await service.generate({ repository: workspace });
    expect(prompts).toHaveLength(1); expect(prompts[0]).toContain("STAGED [REDACTED]"); expect(prompts[0]).not.toContain("UNSTAGED"); expect(prompts[0]).not.toContain("fake-secret");
    expect(result.message).toContain("Improve editor integration"); for (const id of ["spec task 6.4", "R35.8", "R35.9"]) expect(result.message).toContain(id);
    expect(result.model).toBe("fake/cheap"); expect(git("log", "--oneline").trim().split("\n")).toHaveLength(1);
  });
  it("refuses excluded staged files before reading their diff or invoking the model", async () => {
    const { workspace } = fixture(); let calls = 0;
    const service = createCommitMessageService({ workspace, readAllowed: () => false, redact: (text) => { throw new Error(`must not redact ${text.length}`); }, generate: async () => { calls++; return { text: "unsafe", model: "fake/cheap" }; } });
    await expect(service.generate({ repository: workspace })).rejects.toThrow(/excluded|allowed/i); expect(calls).toBe(0);
  });
  it("refuses outside repositories, empty indexes and a changed index during reference collection", async () => {
    const { workspace, git } = fixture(); const outside = mkdtempSync(join(tmpdir(), "mermaide-outside-")); cleanup.push(outside); let calls = 0;
    const base = { workspace, readAllowed: () => true, redact: (text: string) => text, generate: async () => { calls++; return { text: "message", model: "fake/cheap" }; } };
    await expect(createCommitMessageService(base).generate({ repository: outside })).rejects.toThrow(/workspace/i);
    await expect(createCommitMessageService({ ...base, taskReferences: async () => { writeFileSync(join(workspace, "later.ts"), "later"); git("add", "."); return []; } }).generate({ repository: workspace })).rejects.toThrow(/changed/i);
    git("reset", "-q", "HEAD"); await expect(createCommitMessageService(base).generate({ repository: workspace })).rejects.toThrow(/staged/i); expect(calls).toBe(0);
  });
  it("retains staged state and fails if the index changes while the model is generating", async () => {
    const { workspace, git } = fixture();
    const service = createCommitMessageService({ workspace, readAllowed: () => true, redact: (text) => text, generate: async () => { writeFileSync(join(workspace, "code.ts"), "new staged content"); git("add", "."); return { text: "stale message", model: "fake/cheap" }; } });
    await expect(service.generate({ repository: workspace })).rejects.toThrow(/changed/i);
    expect(git("diff", "--cached")).toContain("new staged content");
  });
  it("refuses symlink escapes even when the policy callback accepts them", async () => {
    const { workspace, git } = fixture(); const outside = mkdtempSync(join(tmpdir(), "mermaide-outside-")); cleanup.push(outside);
    writeFileSync(join(outside, "secret"), "private"); symlinkSync(join(outside, "secret"), join(workspace, "escape")); git("add", "escape");
    const service = createCommitMessageService({ workspace, readAllowed: () => true, redact: (text) => text, generate: async () => ({ text: "message", model: "fake/cheap" }) });
    await expect(service.generate({ repository: workspace })).rejects.toThrow(/outside/i);
  });
});
