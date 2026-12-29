#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// R41.3 on the staged Core. Each launch owns fresh home, data and workspace
// directories. Validate readiness after timing, and keep diagnostics separate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { stageCore } from "../build/scripts/bundle-core.mjs";

const budget = JSON.parse(readFileSync(new URL("../perf/budgets.json", import.meta.url))).handshakeMs.p95;
const source = fileURLToPath(new URL("../core/packages/cli/src/main.ts", import.meta.url));
const root = mkdtempSync(join(realpathSync.native(tmpdir()), "mermaide-startup-"));
const core = join(root, "core");
const bundle = join(core, "mermaide.mjs");

async function measure(entry, trace = false) {
  const cwd = mkdtempSync(join(root, "launch-"));
  const home = join(cwd, "home"), workspace = join(cwd, "ws");
  mkdirSync(home);
  mkdirSync(workspace);
  const token = randomBytes(32).toString("base64url");
  const env = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"),
    MERMAIDE_CORE_TOKEN: token, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" };
  delete env.MERMAIDE_STARTUP_ACL_TRACE;
  if (trace) env.MERMAIDE_STARTUP_ACL_TRACE = "1";
  const args = [entry, "serve", "--handshake", "--port", "0", "--workspace", workspace, "--data-dir", join(cwd, "data")];
  const started = performance.now();
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
  const closed = new Promise(resolve => child.once("close", resolve));
  const stderr = createInterface({ input: child.stderr });
  let timings, unavailable = false;
  stderr.on("line", line => {
    if (line.includes("Task worktree storage is unavailable")) unavailable = true;
    if (trace && line.includes('"msg":"Windows startup ACL timings"')) {
      const { claimMs, moduleMs, serveMs, phasesMs, verifiedPaths, verificationMs } = JSON.parse(line);
      timings = { claimMs, moduleMs, serveMs, phasesMs, verifiedPaths, verificationMs };
    }
  });
  try {
    const { line, elapsed } = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => reject(Error("Core exited before its handshake.")));
      createInterface({ input: child.stdout }).once("line", line => resolve({ line, elapsed: performance.now() - started }));
    });
    const { port, pid, protocol } = JSON.parse(line);
    assert.equal(pid, child.pid);
    assert.equal(protocol, 1);
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
    const health = "http://127.0.0.1:" + port + "/v1/health";
    for (const authorized of [false, true]) {
      const response = await fetch(health, { redirect: "error", signal: AbortSignal.timeout(2000),
        headers: authorized ? { authorization: "Bearer " + token } : {} });
      await response.arrayBuffer();
      assert.equal(response.status, authorized ? 200 : 401);
    }
    child.stdin.end();
    assert.equal(await closed, 0);
    assert.ok(!unavailable, "Startup lost worktree support.");
    if (trace) {
      assert.ok(timings?.phasesMs, "Missing Windows startup timings.");
      console.log("Windows startup phases", JSON.stringify({ ...timings, elapsed }));
    }
    return elapsed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

function report(label, times) {
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const middle = Math.floor(times.length / 2);
  const median = (sorted[middle] + sorted[Math.floor((times.length - 1) / 2)]) / 2;
  console.log(label + " startup ms", JSON.stringify({ samples: times.map(Math.round), median, p95, budget, over: times.filter(ms => ms >= budget).length }));
  return p95;
}

try {
  stageCore({ core, platform: process.platform, arch: process.arch });
  const bundled = [], direct = [];
  for (let i = 0; i < 20; i++) {
    bundled.push(await measure(bundle));
    if (i % 4 === 0) direct.push(await measure(source));
  }
  const p95 = report("Bundled", bundled);
  report("Source", direct);
  if (process.platform === "win32") await measure(bundle, true);
  assert.ok(p95 < budget, "Bundled handshake p95 missed R41.3.");
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
