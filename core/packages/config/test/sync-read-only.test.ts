import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigService, KiroConnector, resolveConflict, syncFiles, type MirrorPlan, type SyncConflict } from "../src/index.ts";
import { BaseStore, readLock, sha256, writeLockEntries } from "../src/lock.ts";
import { tempDirs, writeTree } from "./support.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(relative: string, original: string) {
  const dirs = tempDirs();
  roots.push(dirs.root);
  const mermaideRoot = path.join(dirs.workspace, ".mermaide");
  const toolRoot = path.join(dirs.workspace, ".kiro");
  const mermaidePath = path.join(mermaideRoot, relative);
  const toolPath = path.join(toolRoot, relative);
  writeTree(mermaideRoot, { [relative]: original });
  writeTree(toolRoot, { [relative]: original });
  const base = new BaseStore(path.join(dirs.root, "base"));
  const id = `sync:kiro:${relative}`;
  const conflict: SyncConflict = { id, connector: "kiro", mermaidePath, toolPath, baseHash: base.put(Buffer.from(original)) };
  writeLockEntries({ mermaideRoot, replaces: () => false, entries: [{ id, kind: "sync", source: `kiro:.kiro/${relative}`, files: { [`kiro:.kiro/${relative}`]: sha256(original), [`mermaide:${relative}`]: sha256(original) } }] });
  const plan: MirrorPlan = { files: [{ mermaide: relative, tool: toolPath, sync: true }], mermaidePaths: [], toolPathFor: () => toolPath };
  return { dirs, mermaideRoot, toolRoot, mermaidePath, toolPath, base, plan, conflict };
}

const formats = [
  { relative: "settings/mcp.json", newer: '{"version":2,"mcpServers":{}}\n', supported: '{"version":1,"mcpServers":{"local":{"command":"echo"}}}\n' },
  { relative: "hooks/check.json", newer: '{"version":"v2","hooks":[]}\n', supported: '{"version":"v1","hooks":[]}\n' },
  { relative: "steering/check.md", newer: "---\nversion: 2\ninclusion: always\n---\n# Future\n", supported: "---\nversion: 1\ninclusion: always\n---\n# Current\n" },
];

describe("read-only config sync", () => {
  for (const format of formats) {
    for (const protectedSide of ["mermaide", "tool"] as const) {
      for (const operation of ["overwrite", "delete"] as const) {
        it(`preserves newer ${format.relative} on ${protectedSide} during sync ${operation}`, () => {
          const f = fixture(format.relative, format.newer);
          const protectedFile = protectedSide === "mermaide" ? f.mermaidePath : f.toolPath;
          const sourceRoot = protectedSide === "mermaide" ? f.toolRoot : f.mermaideRoot;
          if (operation === "delete") unlinkSync(path.join(sourceRoot, format.relative));
          else writeTree(sourceRoot, { [format.relative]: format.supported });
          const previous = readLock(f.mermaideRoot);
          const outcome = syncFiles({ connector: "kiro", root: f.dirs.workspace, mermaideRoot: f.mermaideRoot, plan: f.plan, base: f.base });
          expect(existsSync(protectedFile)).toBe(true);
          expect(readFileSync(protectedFile, "utf8")).toBe(format.newer);
          expect(outcome.toMermaide).toEqual([]);
          expect(outcome.toTool).toEqual([]);
          expect(outcome.deleted).toEqual([]);
          expect(outcome.conflicts).toContainEqual(expect.objectContaining({ id: f.conflict.id, readOnly: expect.stringMatching(/newer.*read-only/) }));
          expect(readLock(f.mermaideRoot)).toEqual(previous);
        });
      }
    }
  }

  for (const protectedSide of ["mermaide", "tool"] as const) {
    for (const choice of ["side", "merged", "delete"] as const) {
      it(`refuses ${choice} conflict resolution before touching either side when ${protectedSide} is newer`, () => {
        const format = formats[0]!;
        const f = fixture(format.relative, format.newer);
        const otherRoot = protectedSide === "mermaide" ? f.toolRoot : f.mermaideRoot;
        const otherFile = protectedSide === "mermaide" ? f.toolPath : f.mermaidePath;
        if (choice === "delete") unlinkSync(otherFile);
        else writeTree(otherRoot, { [format.relative]: format.supported });
        const previous = readLock(f.mermaideRoot);
        const take = protectedSide === "mermaide" ? "tool" : "mermaide";
        expect(() => resolveConflict({ conflict: f.conflict, choice: choice === "merged" ? { take: "merged", content: format.supported } : { take }, root: f.dirs.workspace, mermaideRoot: f.mermaideRoot, base: f.base })).toThrow(/newer.*read-only/);
        expect(readFileSync(protectedSide === "mermaide" ? f.mermaidePath : f.toolPath, "utf8")).toBe(format.newer);
        expect(existsSync(otherFile)).toBe(choice !== "delete");
        if (choice !== "delete") expect(readFileSync(otherFile, "utf8")).toBe(format.supported);
        expect(readLock(f.mermaideRoot)).toEqual(previous);
      });
    }
  }

  it("reports the read-only reason through ConfigService and refuses resolution as a conflict", async () => {
    const format = formats[0]!;
    const f = fixture(format.relative, format.newer);
    writeTree(f.mermaideRoot, { "connectors.yaml": "version: 1\nconnectors:\n  kiro: { mode: sync }\n" });
    writeTree(f.toolRoot, { [format.relative]: format.supported });
    const config = new ConfigService({ workspace: f.dirs.workspace, userConfigDir: f.dirs.userDir, home: f.dirs.home, connectors: [new KiroConnector()], syncBaseDir: path.join(f.dirs.root, "base") });
    const snapshot = await config.compile();
    expect(snapshot.problems).toContainEqual(expect.objectContaining({ file: f.mermaidePath, message: expect.stringMatching(/newer.*read-only/) }));
    expect(snapshot.conflicts).toContainEqual(expect.objectContaining({ id: f.conflict.id, readOnly: expect.stringMatching(/newer.*read-only/) }));
    await expect(config.resolve(f.conflict.id, { take: "tool" })).rejects.toMatchObject({ kind: "conflict", message: expect.stringMatching(/newer.*read-only/) });
    expect(readFileSync(f.mermaidePath, "utf8")).toBe(format.newer);
    expect(readFileSync(f.toolPath, "utf8")).toBe(format.supported);
  });
});
