import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@mermaide/protocol";
import { workspaceHash, runFilePath } from "../../src/discovery.ts";
import { installService, removeInstallation, setServiceStopped } from "../../src/daemon/service.ts";
import { startService } from "../../src/daemon/control.ts";
const native = vi.hoisted(() => ({ run: async (_binary: string, _args: readonly string[]): Promise<{ stdout: string; stderr: string }> => { throw new Error("No fake manager configured"); } }));
vi.mock("node:child_process", async original => {
 const actual = await original<typeof import("node:child_process")>(), { promisify } = await import("node:util");
 const execFile = () => { throw new Error("Unexpected callback API"); };
 Object.defineProperty(execFile, promisify.custom, { value: (binary: string, args: readonly string[]) => native.run(binary, args) });
 return { ...actual, execFile };
});
const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it("joins the exact native activation winner rather than failing the second client", async () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-activate-"))); roots.push(root); const workspace = join(root, "repo"), home = join(root, "home"), dataDir = join(root, "data"); mkdirSync(workspace); mkdirSync(home);
 const plan = installService({ platform: "darwin", home, workspace, dataDir, node: process.execPath, entry: [join(root, "core.mjs")] }); let loaded = false, bootstraps = 0;
 native.run = async (_binary, args) => {
  if (args[0] === "print") { if (!loaded) throw Object.assign(new Error("not loaded"), { code: 113, stdout: "" }); return { stdout: "path = " + plan.file + "\n", stderr: "" }; }
  expect(args[0]).toBe("bootstrap"); bootstraps++; loaded = true;
  mkdirSync(join(dataDir, "run"), { mode: 0o700 }); writeFileSync(runFilePath(dataDir, workspaceHash(workspace)), JSON.stringify({ version: "0.0.0", protocol: PROTOCOL_VERSION, pid: process.pid, port: 12345, owner: "daemon", workspace, workspaceHash: workspaceHash(workspace), startedAt: new Date().toISOString(), tokenSha256: "0".repeat(64) }), { mode: 0o600 });
  throw Object.assign(new Error("competing bootstrap already loaded it"), { code: 5, stdout: "" });
 };
 try { await expect(startService(plan, false)).resolves.toBeUndefined(); expect(bootstraps).toBe(1); }
 finally { removeInstallation(plan); }
});
