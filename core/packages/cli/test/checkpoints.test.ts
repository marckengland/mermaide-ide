// Task 3.5: where the Core keeps a workspace's checkpoints and what happens without git. Task
// 3.9: the core tool set the Core registers.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { localGitInfo, PolicyEngine, Redactor } from "@mermaide/policy";
import { Sandbox } from "@mermaide/sandbox";
import { coreTools } from "../src/core-tools.ts";
import { checkpointSource } from "../src/serve.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.MERMAIDE_GIT;
});
const temp = () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-cli-checkpoints-")));
  dirs.push(dir);
  mkdirSync(join(dir, "ws"));
  return dir;
};
const logger = pino({ level: "silent" });

describe("checkpointSource", () => {
  it("keeps the shadow repository under the data dir, per workspace", async () => {
    const dir = temp();
    const source = await checkpointSource({ dataDir: join(dir, "data"), workspace: join(dir, "ws"), workspaceHash: "ab".repeat(16), logger });
    if (!("snapshot" in source)) throw new Error(source.unavailable);
    expect(source.snapshot.gitdir).toBe(join(dir, "data", "snapshot", "ab".repeat(16)));
    expect(source.snapshot.worktree).toBe(join(dir, "ws"));
  });

  it("says how to fix it when git can't run", async () => {
    const dir = temp();
    process.env.MERMAIDE_GIT = join(dir, "no-git-here");
    const source = await checkpointSource({ dataDir: join(dir, "data"), workspace: join(dir, "ws"), workspaceHash: "cd".repeat(16), logger });
    expect(source).toEqual({ unavailable: expect.stringMatching(/^Checkpoints need git, and .*no-git-here couldn't run .*Install git, then restart the Agent Core\.$/) });
  });
});

describe("checkpointSource inside the workspace", () => {
  it("refuses a data dir inside the workspace, and says how to fix it", async () => {
    const dir = temp();
    const source = await checkpointSource({ dataDir: join(dir, "ws", "data"), workspace: join(dir, "ws"), workspaceHash: "ef".repeat(16), logger });
    expect(source).toEqual({ unavailable: expect.stringContaining("inside the workspace") });
  });
});

describe("coreTools", () => {
  it("registers the real file, search, shell, and lsp tools, with no test switch", async () => {
    const dir = temp();
    const workspace = join(dir, "ws");
    const permissions = await PolicyEngine.create({ workspace, userConfigDir: join(dir, "config"), git: localGitInfo({ git: "git" }) });
    const tools = coreTools({ workspace, permissions, sandbox: await Sandbox.detect(), redactor: new Redactor(), keychain: { get: () => Promise.resolve({ ok: true, value: undefined }) }, logger });
    try {
      expect(tools.tools.map((tool) => tool.name)).toEqual(["question", "read", "edit", "apply_patch", "process_start", "process_list", "process_output", "process_stop", "write", "ls", "glob", "grep", "shell", "lsp"]);
      expect(tools.tools.find((tool) => tool.name === "shell")?.permissions?.({ command: "ls" })).toEqual([{ kind: "shell", target: "ls", cwd: workspace }]);
    } finally {
      await tools.close();
    }
  });
});
