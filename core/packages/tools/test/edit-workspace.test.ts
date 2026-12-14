import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Workspace } from "../src/paths.ts";
import { EditWorkspace } from "../src/edit-workspace.ts";

const failures = vi.hoisted(() => ({ renameTo: "", growTo: "", maxRead: 0, renames: 0 }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return { ...actual, renameSync: (...args: Parameters<typeof actual.renameSync>) => { failures.renames++; if (String(args[1]) === failures.renameTo) throw new Error("simulated disk failure"); return actual.renameSync(...args); }, readSync: (...args: [number, Buffer, number, number, number]) => { failures.maxRead = Math.max(failures.maxRead, args[3]); if (failures.growTo) { const file = failures.growTo; failures.growTo = ""; actual.writeFileSync(file, "x".repeat(100_000)); } return actual.readSync(...args); } };
});
const roots: string[] = [];
function setup(extra: Partial<ConstructorParameters<typeof EditWorkspace>[0]> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mermaide-edits-")); roots.push(root);
  const workspace = new Workspace(root);
  return { root, edits: new EditWorkspace({ workspace, ...extra }), put: (name: string, content: string) => { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), content); }, get: (name: string) => readFileSync(path.join(root, name), "utf8") };
}
afterEach(() => { failures.renameTo = ""; failures.growTo = ""; failures.maxRead = 0; failures.renames = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe("guarded file transactions", () => {
  it("rejects stale session reads and explicit hashes, returning admitted current content", async () => {
    const { edits, put, get } = setup(); put("a", "old\n"); edits.rememberRead("session", "a", "old\n"); put("a", "external\n");
    expect(await edits.edit("session", { path: "a", oldText: "external", newText: "new" })).toMatchObject({ isError: true, output: expect.stringContaining("external\n") });
    expect(get("a")).toBe("external\n");
    expect(await edits.edit("other", { path: "a", oldText: "external", newText: "new", expected_hash: createHash("sha256").update("old\n").digest("hex") })).toMatchObject({ isError: true });
    expect(await edits.edit("other", { path: "a", oldText: "external", newText: "new" })).toMatchObject({ editedFiles: ["a"] });
  });
  it("isolates read proofs per session and updates the proof after successful edits", async () => {
    const { edits, put, get } = setup(); put("a", "old\n"); edits.rememberRead("one", "a", "old\n"); edits.rememberRead("two", "a", "old\n");
    expect(await edits.edit("one", { path: "a", oldText: "old", newText: "new" })).not.toHaveProperty("isError", true);
    expect(await edits.edit("one", { path: "a", oldText: "new", newText: "next" })).not.toHaveProperty("isError", true);
    expect(await edits.edit("two", { path: "a", oldText: "next", newText: "bad" })).toHaveProperty("isError", true);
    expect(get("a")).toBe("next\n");
  });
  it("gates large whole-file rewrites and placeholders", async () => {
    const { edits, put, get } = setup({ maxRewriteTokens: 10 }); put("a", "a".repeat(100));
    expect(await edits.write("s", { path: "a", content: "small" })).toMatchObject({ isError: true, output: expect.stringMatching(/edit|apply_patch/) });
    expect(get("a")).toHaveLength(100);
    expect(await edits.write("s", { path: "new", content: "// ... existing code ..." })).toHaveProperty("isError", true);
  });
  it("validates all files before any mutation and rolls back a later failed write", async () => {
    const { edits, root, put, get } = setup(); put("a", "old\n"); put("b", "second\n");
    const patch = "*** Begin Patch\n*** Update File: a\n@@\n-old\n+new\n*** Update File: b\n@@\n-second\n+changed\n*** End Patch";
    failures.renameTo = new Workspace(root).resolve("b");
    expect(await edits.patch("s", { patch })).toMatchObject({ isError: true, output: expect.stringMatching(/rolled back/i) });
    expect(get("a")).toBe("old\n"); expect(get("b")).toBe("second\n");
    failures.renames = 0; expect(await edits.patch("s", { patch: patch.replace("-second", "-missing") })).toHaveProperty("isError", true); expect(get("a")).toBe("old\n"); expect(failures.renames).toBe(0);
  });
  it("refuses writes if content changes during asynchronous validation", async () => {
    let change = false;
    const { edits, root, put, get } = setup({ diagnostics: async (_file, _text) => { if (change) writeFileSync(path.join(root, "a"), "outside\n"); return { available: true, errors: [] }; } });
    put("a", "old\n"); change = true;
    expect(await edits.edit("s", { path: "a", oldText: "old", newText: "new" })).toMatchObject({ isError: true, output: expect.stringContaining("outside") });
    expect(get("a")).toBe("outside\n");
  });
  it("blocks only new syntax errors and reports only new diagnostic errors", async () => {
    const existing = { line: 0, character: 0, message: "pre-existing", code: "old", syntax: false };
    const { edits, put, get } = setup({ diagnostics: async (_file, text) => ({ available: true, errors: [existing, ...(text.includes("broken") ? [{ line: 1, character: 0, message: "new syntax", syntax: true }] : []), ...(text.includes("semantic") ? [{ line: 2, character: 0, message: "new semantic", syntax: false }] : [])] }) });
    put("a", "old\n");
    expect(await edits.edit("s", { path: "a", oldText: "old", newText: "broken" })).toMatchObject({ isError: true, output: expect.stringContaining("new syntax") }); expect(get("a")).toBe("old\n");
    const result = await edits.edit("s", { path: "a", oldText: "old", newText: "semantic" }); expect(result).not.toHaveProperty("isError", true); expect(result.output).toContain("new semantic"); expect(result.output).not.toContain("pre-existing");
  });
  it("checks current policy before stale content and refuses outside symlinks", async () => {
    let denied = false; const { edits, root, put } = setup({ readDenied: () => denied }); put("a", "secret-value"); edits.rememberRead("s", "a", "before"); denied = true;
    const result = await edits.edit("s", { path: "a", oldText: "secret-value", newText: "new" }); expect(result.isError).toBe(true); expect(result.output).not.toContain("secret-value");
    const outside = mkdtempSync(path.join(tmpdir(), "mermaide-outside-")); roots.push(outside); writeFileSync(path.join(outside, "private"), "outside"); symlinkSync(outside, path.join(root, "link")); denied = false;
    expect(await edits.write("s", { path: "link/private", content: "bad" })).toHaveProperty("isError", true); expect(readFileSync(path.join(outside, "private"), "utf8")).toBe("outside");
    expect(await edits.write("s", { path: "../escape", content: "bad" })).toHaveProperty("isError", true); expect(existsSync(path.join(root, "escape"))).toBe(false);
  });
  it("bounds a file that grows after stat instead of reading its full new contents", async () => {
    const { edits, root, put, get } = setup(); put("a", "old"); failures.growTo = path.join(root, "a");
    expect(await edits.edit("s", { path: "a", oldText: "old", newText: "new" })).toMatchObject({ isError: true, output: expect.stringMatching(/changed while reading/) });
    expect(failures.maxRead).toBeLessThanOrEqual(4); expect(get("a")).toHaveLength(100_000);
  });
  it("offers model repair as advisory feedback only after a missing match", async () => {
    let calls = 0;
    const { edits, put, get } = setup({ repair: async (input) => { calls++; expect(input.sessionId).toBe("s"); return { oldText: "actual", newText: "changed" }; } }); put("a", "actual\n");
    const result = await edits.edit("s", { path: "a", oldText: "completely missing", newText: "requested" });
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("Suggested next edit") }); expect(result.output).toContain("actual"); expect(get("a")).toBe("actual\n"); expect(calls).toBe(1);
    put("a", "duplicate duplicate"); await edits.edit("s", { path: "a", oldText: "duplicate", newText: "x" }); expect(calls).toBe(1);
  });
  it("does not turn a fixer noChangesRequired into success and rechecks source and policy", async () => {
    let denied = false;
    const { edits, root, put, get } = setup({ readDenied: () => denied, repair: async () => { denied = true; writeFileSync(path.join(root, "a"), "private outside change"); return { noChangesRequired: true }; } }); put("a", "actual\n");
    const result = await edits.edit("s", { path: "a", oldText: "missing request", newText: "x" }); expect(result.isError).toBe(true); expect(result.output).not.toContain("private outside change"); expect(result.output).not.toContain("Suggested next edit"); expect(get("a")).toBe("private outside change");
    const other = setup({ repair: async () => ({ noChangesRequired: true }) }); other.put("a", "actual\n");
    expect(await other.edits.edit("s", { path: "a", oldText: "missing request", newText: "x" })).toMatchObject({ isError: true, output: expect.stringContaining("noChangesRequired") }); expect(other.get("a")).toBe("actual\n");
  });
  it("allows an already syntax-broken file to change and reports only its new errors", async () => {
    const { edits, put, get } = setup({ diagnostics: async (_file, text) => ({ available: true, errors: [{ line: 0, character: 0, message: text.includes("old") ? "existing syntax" : "changed syntax", syntax: true }] }) }); put("a", "old syntax\n");
    const result = await edits.edit("s", { path: "a", oldText: "old syntax", newText: "new syntax" }); expect(result).not.toHaveProperty("isError", true); expect(result.output).toContain("changed syntax"); expect(result.output).not.toContain("existing syntax"); expect(get("a")).toBe("new syntax\n");
  });
  it("removes only transaction-created empty directories during rollback", async () => {
    const { root, edits, put, get } = setup(); put("b", "old\n"); failures.renameTo = new Workspace(root).resolve("b");
    const result = await edits.patch("s", { patch: "*** Begin Patch\n*** Add File: newly/created/a\n+new\n*** Update File: b\n@@\n-old\n+changed\n*** End Patch" }); expect(result).toHaveProperty("isError", true); expect(get("b")).toBe("old\n"); expect(existsSync(path.join(root, "newly"))).toBe(false);
  });
  it("serializes edits across independent tool instances sharing a file", async () => {
    let active = 0, maximum = 0;
    const diagnostics = async () => { active++; maximum = Math.max(maximum, active); await Promise.resolve(); active--; return { errors: [], available: true }; };
    const { root, edits, put, get } = setup({ diagnostics }); put("a", "old\n"); const other = new EditWorkspace({ workspace: new Workspace(root), diagnostics });
    const results = await Promise.all([edits.edit("s", { path: "a", oldText: "old", newText: "first" }), other.edit("s", { path: "a", oldText: "old", newText: "second" })]);
    expect(results.filter((result) => !result.isError)).toHaveLength(1); expect(maximum).toBe(1); expect(get("a")).toBe("first\n");
  });
});
