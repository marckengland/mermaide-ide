import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SecretReferences } from "@mermaide/policy";
import type { SandboxProfile, SpawnTarget } from "@mermaide/sandbox";
import { shellTool, Workspace } from "../src/index.ts";

it("passes the configured terminal profile's arguments before the shell command through the sandbox", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shell-profile-"))); let captured: SpawnTarget | undefined;
  try {
    const tool = shellTool({ workspace: new Workspace(root), shell: "/bin/zsh", shellArgs: ["-l", "-i"], env: {}, secrets: new SecretReferences({ lookups: [] }), profile: () => ({} as SandboxProfile), sandbox: { wrap: async (target) => { captured = target; throw new Error("Fixture stops before launching"); } } });
    const context = { sessionId: "owner", turnId: "turn", callId: "call", idempotencyKey: "key", signal: new AbortController().signal } as Parameters<typeof tool.run>[1];
    await tool.run({ command: "echo ready" }, context);
    expect(captured).toMatchObject({ file: "/bin/zsh", args: ["-l", "-i", "-c", "echo ready"], cwd: root });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
