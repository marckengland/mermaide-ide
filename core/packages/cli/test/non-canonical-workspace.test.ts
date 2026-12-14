// A workspace opened through a path that isn't its canonical one: a symlinked folder, and on
// macOS the OS temp folder itself (`/var/…` is `/private/var/…`). Windows' 8.3 short names
// (`C:\Users\RUNNER~1`) are the same bug: the product must judge the workspace's own files
// inside it whichever spelling reaches it, so `.env` stays denied and steering stays internal.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolContext } from "@mermaide/engine";
import { localGitInfo, PolicyEngine, Redactor } from "@mermaide/policy";
import { SessionId, TurnId } from "@mermaide/protocol";
import { Sandbox } from "@mermaide/sandbox";
import { Inliner, policyReadAccess } from "@mermaide/steering";
import { coreTools } from "../src/core-tools.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `<tmp>/real/ws` with a `.env`, a note, and a steering reference, opened as `<tmp>/alias/ws` (tmp as the OS names it, not canonicalized). */
function aliasedWorkspace() {
  const base = mkdtempSync(join(tmpdir(), "mermaide-alias-ws-"));
  dirs.push(base);
  const real = join(base, "real", "ws");
  mkdirSync(join(real, "docs"), { recursive: true });
  writeFileSync(join(real, ".env"), "API=needle\n");
  writeFileSync(join(real, "notes.md"), "needle in notes\n");
  writeFileSync(join(real, "docs", "shared.md"), "Shared text.\n");
  // A junction on Windows needs no symlink privilege.
  symlinkSync(join(base, "real"), join(base, "alias"), process.platform === "win32" ? "junction" : "dir");
  return { base, real, workspace: join(base, "alias", "ws") };
}

const context = (): ToolContext => ({ sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), callId: "tc_1", idempotencyKey: "key", signal: new AbortController().signal });

describe("a workspace opened through a non-canonical path", () => {
  it("still denies .env to read and grep", async () => {
    const { base, real, workspace } = aliasedWorkspace();
    const canonical = realpathSync.native(real);
    expect(realpathSync.native(workspace)).toBe(canonical);
    expect(workspace).not.toBe(canonical);
    const permissions = await PolicyEngine.create({ workspace, userConfigDir: join(base, "config"), home: join(base, "home"), git: localGitInfo({ git: "git" }) });
    const tools = coreTools({ workspace, permissions, sandbox: await Sandbox.detect(), redactor: new Redactor(), keychain: { get: () => Promise.resolve({ ok: true, value: undefined }) }, logger: pino({ level: "silent" }) });
    try {
      // The .env as written through the alias, as the tools' canonical root names it, and relative.
      for (const target of [join(workspace, ".env"), join(canonical, ".env"), ".env"]) {
        expect(permissions.evaluate({ kind: "read", target, cwd: workspace }).decision, target).toBe("deny");
      }
      expect(permissions.evaluate({ kind: "read", target: join(workspace, "notes.md") }).decision).toBe("allow");
      const grep = tools.tools.find((tool) => tool.name === "grep");
      const found = await grep?.run({ pattern: "needle" }, context());
      expect(found?.output).toBe("notes.md\n  1: needle in notes\n(1 matches in files the policy denies were left out)");
    } finally {
      await tools.close();
    }
  });

  it("inlines steering's #[[file:]] targets as workspace files, not external_directory reads", async () => {
    const { base, workspace } = aliasedWorkspace();
    const policy = await PolicyEngine.create({ workspace, userConfigDir: join(base, "config"), home: join(base, "home"), git: localGitInfo({ git: "git" }) });
    const inliner = new Inliner({ workspace, readAccess: policyReadAccess({ policy }) });
    const text = inliner.resolve("First: #[[file:docs/shared.md]]", join(workspace, ".mermaide", "steering", "a.md"));
    expect(inliner.problems).toEqual([]);
    expect(text).toBe('First: <file path="docs/shared.md">\nShared text.\n</file>');
    expect(inliner.resolve("#[[file:.env]]", join(workspace, ".mermaide", "steering", "b.md"))).toContain("was not inlined");
  });
});
