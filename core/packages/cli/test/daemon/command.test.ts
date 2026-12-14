import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installService } from "../../src/daemon/service.ts";
import { runDaemonCommand } from "../../src/daemon/command.ts";
it("reports failed inspection as unknown rather than a false stopped/uninstalled state", async () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-status-"))), home = join(root, "home"), workspace = join(root, "repo"), dataDir = join(root, "data"); mkdirSync(home); mkdirSync(workspace);
 const plan = installService({ platform: "darwin", home, workspace, dataDir, node: process.execPath, entry: [join(root, "core.mjs")] }); writeFileSync(plan.file, "changed by another actor");
 let output = ""; const write = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += String(chunk); return true; });
 try { expect(await runDaemonCommand({ action: "status", workspace, dataDir, json: true }, { node: process.execPath, entry: [join(root, "core.mjs")] })).toBe(1); const value = JSON.parse(output); expect(value.problem).toEqual(expect.any(String)); expect(value).not.toHaveProperty("installed"); expect(value).not.toHaveProperty("running"); }
 finally { write.mockRestore(); rmSync(root, { recursive: true, force: true }); }
});
