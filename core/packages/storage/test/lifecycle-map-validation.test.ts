import { expect, it } from "vitest";
import { mappedWorkspacePath, validateWorkspaceMap } from "../src/lifecycle/workspace-map.ts";
import type { ArchiveManifest } from "../src/lifecycle/archive-format.ts";

const a = "a".repeat(32), b = "b".repeat(32), c = "c".repeat(32);
const manifest: ArchiveManifest = { version: 1, createdAt: "2026-11-03T00:00:00.000Z", files: [a, b].map(id => ({ root: "data", path: `workspaces/${id}/core.db`, size: 0, mode: 0o600, sha256: "0".repeat(64) })), omissions: [], databases: [] };
it("maps only explicitly owned workspace namespaces and leaves arbitrary content paths unchanged", () => {
  expect(validateWorkspaceMap(manifest, { [a]: c })).toEqual({ [a]: c });
  expect(mappedWorkspacePath(`workspaces/${a}/core.db`, { [a]: c })).toBe(`workspaces/${c}/core.db`);
  expect(mappedWorkspacePath(`tool-output/${a}/output.json`, { [a]: c })).toBe(`tool-output/${c}/output.json`);
  expect(mappedWorkspacePath(`docs/${a}/readme`, { [a]: c })).toBe(`docs/${a}/readme`);
  expect(mappedWorkspacePath(`workspaces/${b}/core.db`, { [a]: c })).toBe(`workspaces/${b}/core.db`);
});
it("refuses unknown source IDs, malformed identities, merges, swaps, and shared destinations", () => {
  expect(() => validateWorkspaceMap(manifest, { [c]: a })).toThrow(/present/);
  expect(() => validateWorkspaceMap(manifest, { [a]: "../escape" })).toThrow(/identit/);
  expect(() => validateWorkspaceMap(manifest, { [a]: b })).toThrow(/merge/);
  expect(() => validateWorkspaceMap(manifest, { [a]: b, [b]: a })).toThrow(/merge/);
  expect(() => validateWorkspaceMap(manifest, { [a]: c, [b]: c })).toThrow(/merge/);
});
