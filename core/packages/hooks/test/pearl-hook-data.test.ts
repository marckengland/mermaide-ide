import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { CommandRunner } from "../src/index.ts";

it("keeps the reviewed bundle read-only and grants only its declared separate data root", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-hook-data-"))), bundle = path.join(root, "bundle"), dataRoot = path.join(root, "data"); mkdirSync(bundle);
  let checked = false;
  const runner = new CommandRunner({ env: {}, secrets: { prepare: async () => { throw new Error("Unexpected secret resolution"); } }, profile: () => ({ writable: [], readOnly: [], denyRead: { home: root, patterns: [], paths: [] }, network: { kind: "none" } }), sandbox: { wrap: async (_target, profile) => { expect(profile.readOnly).toContain(bundle); expect(profile.writable).toContainEqual({ path: dataRoot, kind: "cache" }); checked = true; throw new Error("Captured without execution"); } } });
  try {
    await runner.run({ literalConfig: true, command: "echo fixture", cwd: root, timeoutSec: 1, label: "owned fixture", pearl: { root: bundle, dataRoot, admitted: () => true } });
    expect(checked).toBe(true); expect(existsSync(dataRoot)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("does not execute a Pearl hook whose source changed during sandbox preparation", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-hook-race-"))), bundle = path.join(root, "bundle"), dataRoot = path.join(root, "data"), marker = path.join(root, "started"); mkdirSync(bundle);
  let admitted = true;
  const runner = new CommandRunner({ env: {}, secrets: { prepare: async () => { throw new Error("Unexpected secret resolution"); } }, profile: () => ({ writable: [], readOnly: [], denyRead: { home: root, patterns: [], paths: [] }, network: { kind: "none" } }), sandbox: { wrap: async () => { await Promise.resolve(); admitted = false; return { command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker], cwd: root, env: {}, sandboxed: true, release: async () => {} }; } } });
  try {
    const result = await runner.run({ literalConfig: true, command: "echo fixture", cwd: root, timeoutSec: 1, label: "owned fixture", pearl: { root: bundle, dataRoot, admitted: () => admitted } });
    expect(existsSync(marker)).toBe(false); expect(result).toMatchObject({ kind: "failed", message: expect.stringMatching(/changed|admission/) });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
