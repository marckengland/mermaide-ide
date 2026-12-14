import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import type { WorktreeTask, WorktreeReview, WorktreeMergeRequest } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("authenticates workspace worktree operations, validates input and requires the reviewed merge hash", async () => {
  const h = harness({}), token = "a".repeat(43), id = `wt_${"a".repeat(32)}`, reviewHash = "5".repeat(64);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(":memory:");
  let task: WorktreeTask | null = null, settings = { concurrency: 3, basePort: 3000 }; const calls: string[] = [];
  const find = (requested: string): WorktreeTask => { if (!task || requested !== task.id) throw Object.assign(new Error("No such worktree in this workspace."), { code: "not_found" }); return task; };
  const worktrees = {
    inventory: async () => { calls.push("inventory"); return { settings, tasks: task ? [task] : [] }; },
    configure: async (input: typeof settings) => { calls.push("configure"); settings = input; return settings; },
    prepare: async (input: { spec: string; task: string }) => {
      calls.push("prepare"); task = { id, ...input, branch: `mermaide/${input.spec}/${input.task}`, base: "1".repeat(40), root: dir + "/owned-task", status: "ready", portBase: 3000, environment: { PORT: "3000", MERMAIDE_PORT_BASE: "3000" }, createdAt: "2026-11-04T00:00:00.000Z", error: null, mergedCommit: null }; return task;
    },
    complete: async (requested: string) => { const result = find(requested); result.status = "in_review"; return result; },
    review: async (requested: string): Promise<WorktreeReview> => {
      find(requested);
      return { id, reviewHash, base: "1".repeat(40), sourceHead: "1".repeat(40), taskTree: "2".repeat(40), destinationHead: "1".repeat(40), destinationBranch: "main", sourceIndexHash: "3".repeat(64), destinationIndexHash: "4".repeat(64), files: [{ path: "hello.txt", status: "M", beforeMode: "100644", afterMode: "100644", before: "1".repeat(40), after: "2".repeat(40), binary: false }], patch: "--- a/hello.txt\n+++ b/hello.txt\n+reviewed\n", conflicts: [], overlaps: [], problems: [], canMerge: true };
    },
    merge: async (requested: string, input: WorktreeMergeRequest) => {
      const result = find(requested); calls.push("merge");
      if (input.reviewHash !== reviewHash) throw Object.assign(new Error("The review is stale."), { code: "conflict" });
      result.status = "merged"; result.mergedCommit = "a".repeat(40); return { commit: result.mergedCommit, retained: true, cleanupReason: null };
    },
    remove: async (requested: string) => { find(requested); task = null; return { removed: true, reason: null }; },
  };
  const server = createServer({ engine: h.engine, token, version: "0.0.0", catalog, secrets, telemetry, worktrees, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-04T00:00:00.000Z" } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}`;
    const call = (method: string, suffix = "", body?: unknown) => fetch(base + "/mermaide/v1/worktrees" + suffix, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect((await fetch(base + "/mermaide/v1/worktrees")).status).toBe(401); expect(calls).toEqual([]);
    const inventory = await call("GET"); expect(inventory.status).toBe(200); expect(await inventory.json()).toEqual({ settings, tasks: [] });
    expect((await call("PUT", "/settings", { concurrency: 0, basePort: 3000 })).status).toBe(400);
    expect((await call("PUT", "/settings", { concurrency: 2, basePort: 3000 })).status).toBe(200);
    expect((await call("POST", "", { spec: "shop", task: "../outside" })).status).toBe(400);
    expect((await call("POST", "", { spec: "shop", task: "1", root: "/another-workspace" })).status).toBe(400);
    expect(calls.filter(value => value === "prepare")).toHaveLength(0);
    const prepared = await call("POST", "", { spec: "shop", task: "1" }); expect(prepared.status).toBe(200);
    expect(await prepared.json()).toMatchObject({ task: { id, status: "ready" } });
    expect((await call("GET", `/wt_${"b".repeat(32)}/review`)).status).toBe(404);
    expect((await call("POST", `/${id}/complete`, {})).status).toBe(200);
    const review = await call("GET", `/${id}/review`); expect(review.status).toBe(200); expect(await review.json()).toMatchObject({ reviewHash, canMerge: true });
    expect((await call("POST", `/${id}/merge`, { reviewHash, mode: "merge", keep: true, reviewed: false })).status).toBe(400);
    expect((await call("POST", `/${id}/merge`, { reviewHash: "6".repeat(64), mode: "merge", keep: true, reviewed: true })).status).toBe(409);
    expect((await call("POST", `/${id}/merge`, { reviewHash, mode: "merge", keep: true, reviewed: true })).status).toBe(200);
    expect((await call("POST", `/${id}/remove`, { reviewHash, reviewed: true })).status).toBe(200);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
