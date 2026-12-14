import { mkdtempSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceNavigator } from "../../src/editor/navigation.ts";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), "mermaide-editor-nav-")); cleanup.push(workspace); writeFileSync(join(workspace, "source file.ts"), "one\ntwo\nthree\n");
  let excluded: string | null = null; const opened: unknown[] = [];
  const navigator = new WorkspaceNavigator({ workspace, call: async () => ({ ok: true, value: { results: [{ path: "source file.ts", excluded, ignored: false }] } }), open: async (source) => { opened.push(source); } });
  return { workspace, navigator, opened, exclude: () => { excluded = "private"; } };
}
describe("editor workspace-link admission", () => {
  it("opens a percent-encoded Markdown workspace link at its exact source range", async () => {
    const s = fixture(); expect(await s.navigator.open({ href: "source%20file.ts#L2-L3" })).toMatchObject({ ok: true });
    expect(s.opened).toEqual([{ file: realpathSync(join(s.workspace, "source file.ts")), startLine: 2, endLine: 3 }]);
  });
  it("refuses commands, remote URLs, traversal, missing files and symlinks outside the workspace", async () => {
    const s = fixture(); const outside = mkdtempSync(join(tmpdir(), "mermaide-editor-out-")); cleanup.push(outside); writeFileSync(join(outside, "secret"), "secret"); symlinkSync(join(outside, "secret"), join(s.workspace, "escape"));
    for (const href of ["command:workbench.action.openSettings", "https://example.com", "../secret", "%2e%2e/secret", "missing.ts", "escape", "source%20file.ts#L3-L2"]) expect(await s.navigator.open({ href })).toMatchObject({ ok: false });
    expect(s.opened).toEqual([]);
  });
  it("fails closed for excluded files and unavailable exclusion checks", async () => {
    const s = fixture(); s.exclude(); expect(await s.navigator.open({ href: "source%20file.ts" })).toMatchObject({ ok: false }); expect(s.opened).toEqual([]);
    const nav = new WorkspaceNavigator({ workspace: s.workspace, call: async () => ({ ok: false, error: { status: 503, code: "unavailable", message: "offline" } }), open: async () => { throw new Error("must not open"); } });
    expect(await nav.open({ href: "source%20file.ts" })).toMatchObject({ ok: false });
  });
});
