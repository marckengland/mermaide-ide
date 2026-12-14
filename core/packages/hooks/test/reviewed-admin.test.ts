import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { HookEngine, HookManager } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
it("returns the written hook identity while keeping it unavailable until its configuration review", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewed-hook-"))); dirs.push(root);
  const workspace = path.join(root, "ws"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide");
  mkdirSync(workspace); mkdirSync(userConfigDir, { recursive: true });
  const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(root, "private") });
  const config = new ConfigService({ workspace, home, userConfigDir, safety: gate });
  await config.compile(); await gate.approveTrust(gate.trustReviewHash());
  const engine = new HookEngine({ workspace, items: () => config.last?.effective ?? [], admitted: (item) => gate.isApproved(item), run: async () => ({ kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }), redact: (text) => text });
  const manager = new HookManager({ config, engine });
  const result = await manager.change({ op: "create", scope: "workspace", hook: { name: "Inspect", trigger: "Stop", action: { type: "agent", prompt: "Inspect changes." } } });
  expect(result.id).toBe("hook:inspect/Inspect"); expect(result.list.hooks).toEqual([]);
  const review = gate.reviews().find((item) => item.kind === "hook")!;
  await gate.approve(review.reviewId, review.reviewHash);
  expect((await manager.list()).hooks.map((hook) => hook.id)).toEqual([result.id]);
});
