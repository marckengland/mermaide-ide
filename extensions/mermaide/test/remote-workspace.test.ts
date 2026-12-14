import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRemoteWorkspace } from "../src/remote/workspace.ts";
it("binds a remote extension host to its approved workspace and refuses missing or substituted bindings", () => {
  const root = mkdtempSync(join(tmpdir(), "remote-binding-"));
  try {
    const workspace = join(root, "workspace"), other = join(root, "other"), alias = join(root, "alias");
    mkdirSync(workspace); mkdirSync(other); symlinkSync(workspace, alias);
    expect(() => assertRemoteWorkspace(workspace, "mermaide-ssh", alias)).not.toThrow();
    expect(() => assertRemoteWorkspace(other, "mermaide-ssh", workspace)).toThrow(/workspace/i);
    expect(() => assertRemoteWorkspace(workspace, "mermaide-ssh", undefined)).toThrow(/workspace/i);
    expect(() => assertRemoteWorkspace(other, undefined, undefined)).not.toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
