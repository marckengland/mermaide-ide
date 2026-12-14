import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyPatchTool, EditWorkspace, editTool, readTool, Workspace, writeTool } from "../src/index.ts";
import type { ToolContext } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "mermaide-edit-tools-")); roots.push(root);
  const workspace = new Workspace(root), edits = new EditWorkspace({ workspace });
  const context: ToolContext = { sessionId: SessionId.parse("ses_00000000000000000000000000"), turnId: TurnId.parse("trn_00000000000000000000000000"), callId: "call_edit", idempotencyKey: "edit", signal: new AbortController().signal };
  return { root, workspace, edits, context, options: { workspace, edits } };
}
describe("edit tool boundary", () => {
  it("tracks real admitted reads and rejects subsequent stale writes", async () => {
    const { root, options, context } = fixture(); writeFileSync(path.join(root, "a"), "before\n");
    expect(await readTool(options).run({ path: "a" }, context)).not.toHaveProperty("isError", true);
    writeFileSync(path.join(root, "a"), "outside\n");
    expect(await editTool(options).run({ path: "a", oldText: "outside", newText: "bad" }, context)).toMatchObject({ isError: true, output: expect.stringContaining("outside") });
    expect(await writeTool(options).run({ path: "a", content: "bad" }, context)).toHaveProperty("isError", true);
    expect(readFileSync(path.join(root, "a"), "utf8")).toBe("outside\n");
  });
  it("declares both read and write actions for every source and move destination", async () => {
    const { workspace, options } = fixture();
    expect(editTool(options).permissions?.({ path: "a", oldText: "x", newText: "y" })).toEqual([{ kind: "read", target: "a", cwd: workspace.root }, { kind: "write", target: "a", cwd: workspace.root }]);
    const patch = "*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n+y\n*** End Patch";
    expect(applyPatchTool(options).permissions?.({ patch })).toEqual(["a", "b"].flatMap((target) => [{ kind: "read", target, cwd: workspace.root }, { kind: "write", target, cwd: workspace.root }]));
  });
  it("applies a real patch and returns changed files, while invalid arguments write nothing", async () => {
    const { root, options, context } = fixture(); writeFileSync(path.join(root, "a"), "old\n");
    const result = await applyPatchTool(options).run({ patch: "*** Begin Patch\n*** Update File: a\n@@\n-old\n+new\n*** End Patch" }, context);
    expect(result).toMatchObject({ editedFiles: ["a"] }); expect(readFileSync(path.join(root, "a"), "utf8")).toBe("new\n");
    expect(await editTool(options).run({ path: "a", oldText: "new", newText: "bad", replaceAll: "yes" }, context)).toHaveProperty("isError", true);
    expect(readFileSync(path.join(root, "a"), "utf8")).toBe("new\n");
  });
  it("admits a read before inspecting even the file type or contents", async () => {
    const { root, options, context } = fixture(); writeFileSync(path.join(root, "a"), Buffer.from([0, 1, 2]));
    expect(await readTool({ ...options, readDenied: () => true }).run({ path: "a" }, context)).toMatchObject({ isError: true, output: expect.stringMatching(/policy denies reading/) });
  });
});
