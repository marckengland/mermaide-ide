import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openBudgetStore } from "../src/budgets.ts";

it("recovers an abruptly killed dispatch without reclassifying another live Core's call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-orphan-"));
  const path = join(dir, "telemetry.db"), at = Date.UTC(2026, 10, 3, 4);
  const children: ChildProcessWithoutNullStreams[] = [];
  const store = openBudgetStore(path, { clock: () => at });
  try {
    store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
    for (const id of ["orphan", "live"]) {
      const child = spawn(process.execPath, ["--experimental-transform-types", fileURLToPath(new URL("./support/budget-orphan-worker.mjs", import.meta.url)), path, id, String(at)], { stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      await new Promise<void>((resolve, reject) => {
        let output = "", errors = "";
        child.stdout.on("data", chunk => { output += String(chunk); if (output.includes("dispatched\n")) resolve(); });
        child.stderr.on("data", chunk => { errors += String(chunk); });
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Worker exited before dispatch: " + errors)));
      });
    }
    const reopened = openBudgetStore(path, { clock: () => at });
    try {
      expect(reopened.list()[0]).toMatchObject({ reservedUsd: 0.4, unresolvedCalls: 0 });
      const exit = once(children[0]!, "exit");
      children[0]!.kill("SIGKILL");
      await exit;
      expect(reopened.list()[0]).toMatchObject({ reservedUsd: 0.4, unresolvedCalls: 1 });
      expect(reopened.db.prepare("SELECT state FROM budget_call WHERE id='live'").pluck().get()).toBe("dispatched");
      expect(reopened.reserve({ id: "next", workspaceHash: "workspace", sessionId: "next", specId: null, role: "backend", model: "fake/model", atMs: at, projectedUsd: 0.1, reservedUsd: 0.1 }).admitted).toBe(false);
    } finally { reopened.close(); }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, "exit"); child.kill("SIGKILL"); await exit; }
    store.close(); rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
