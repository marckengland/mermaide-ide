import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@mermaide/protocol";
import { readAttachRunFile } from "../src/connect.ts";
import { runFilePath, workspaceHash, writeRunFile } from "../src/runfile.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-discovery-alias-")));
  const workspace = path.join(root, "workspace"), storage = path.join(root, "storage"), dataDir = path.join(storage, "data");
  for (const directory of [workspace, storage, dataDir, path.join(dataDir, "run")]) mkdirSync(directory, { mode: 0o700 });
  const run = { port: 12345, pid: process.pid, protocol: PROTOCOL_VERSION, version: "test", workspace, workspaceHash: workspaceHash(workspace), tokenSha256: "a".repeat(64), startedAt: new Date().toISOString() };
  const file = runFilePath(dataDir, run.workspaceHash); writeRunFile(file, run);
  return { root, workspace, storage, dataDir, run, file };
}

it.skipIf(process.platform === "win32")("discovers the same private launch through an aliased ancestor without treating the run directory as a symlink", () => {
  const f = fixture();
  try {
    const alias = path.join(f.root, "alias"); symlinkSync(f.storage, alias, "dir");
    expect(readAttachRunFile({ workspace: f.workspace, dataDir: path.join(alias, "data") })).toEqual(f.run);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32")("still refuses symlinked data roots, run directories, and run files", () => {
  const f = fixture();
  try {
    const linkedRoot = path.join(f.root, "linked-data"); symlinkSync(f.dataDir, linkedRoot, "dir");
    expect(() => readAttachRunFile({ workspace: f.workspace, dataDir: linkedRoot })).toThrow(/without symlinks/);
    const runDirectory = path.dirname(f.file), movedRun = path.join(f.dataDir, "moved-run");
    renameSync(runDirectory, movedRun); symlinkSync(movedRun, runDirectory, "dir");
    expect(() => readAttachRunFile({ workspace: f.workspace, dataDir: f.dataDir })).toThrow(/without symlinks/);
    rmSync(runDirectory); renameSync(movedRun, runDirectory);
    const movedFile = f.file + ".original"; renameSync(f.file, movedFile); symlinkSync(movedFile, f.file);
    expect(() => readAttachRunFile({ workspace: f.workspace, dataDir: f.dataDir })).toThrow(/without symlinks/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
