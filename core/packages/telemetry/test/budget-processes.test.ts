import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openBudgetStore } from "../src/budgets.ts";

it("admits at most the available funds when six processes reserve at the same instant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-processes-"));
  const path = join(dir, "telemetry.db");
  const at = Date.UTC(2026, 10, 3, 4);
  const store = openBudgetStore(path, { clock: () => at });
  const children: ReturnType<typeof spawn>[] = [];
  try {
    store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
    const jobs = Array.from({ length: 6 }, (_, index) => {
      const child = spawn(process.execPath, ["--experimental-transform-types", fileURLToPath(new URL("./support/budget-worker.mjs", import.meta.url)), path, "process-" + index, String(at)], { stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      let output = "", errors = "";
      let loaded!: () => void;
      const ready = new Promise<void>(resolve => { loaded = resolve; });
      child.stdout!.on("data", chunk => { output += String(chunk); if (output.includes("ready\n")) loaded(); });
      child.stderr!.on("data", chunk => { errors += String(chunk); });
      const done = new Promise<boolean>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => { loaded(); if (code !== 0) reject(new Error(errors)); else resolve(output.trim().endsWith("true")); });
      });
      return { child, ready, done };
    });
    await Promise.all(jobs.map(job => job.ready));
    for (const job of jobs) job.child.stdin!.end("reserve\n");
    const results = await Promise.all(jobs.map(job => job.done));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(store.list()[0]?.reservedUsd).toBe(1);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
