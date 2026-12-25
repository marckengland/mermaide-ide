import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService } from "../src/index.ts";
import { writeTree } from "./support.ts";

it("supplies the active workspace to user-scope Claude hooks", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-context-"))), workspace = path.join(root, "workspace"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide"); mkdirSync(workspace); mkdirSync(userConfigDir, { recursive: true });
  try {
    writeTree(path.join(userConfigDir, "pearls/kit"), { ".claude-plugin/plugin.json": { name: "kit" }, "hooks/hooks.json": { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: 'echo "$CLAUDE_PROJECT_DIR"' }] }] } } });
    const config = new ConfigService({ workspace, home, userConfigDir }), snapshot = await config.compile();
    const hook = snapshot.effective.find(item => item.kind === "hook"); expect(hook?.pearl?.env.CLAUDE_PROJECT_DIR).toBe(workspace);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
