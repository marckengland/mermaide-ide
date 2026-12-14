import { mkdirSync, mkdtempSync, readFileSync, existsSync, symlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SandboxProfile } from "@mermaide/sandbox";
import { Redactor, SecretReferences } from "@mermaide/policy";
import * as tools from "../src/index.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
function fixture(extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "process-manager-"))); const redactor = new Redactor();
  const manager = new tools.ProcessManager({ workspace: new tools.Workspace(root), sandbox: { wrap: async (spawn) => ({ command: spawn.file, args: spawn.args, env: spawn.env, cwd: spawn.cwd, sandboxed: false, release: async () => {} }) }, profile: () => ({} as SandboxProfile), secrets: new SecretReferences({ lookups: [], known: redactor }), redact: (text) => redactor.redact(text).text, ...extra });
  cleanup.push(async () => { await manager.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, manager, redactor };
}
async function eventually(check: () => boolean | Promise<boolean>) { const until = Date.now() + 5000; while (!(await check())) { if (Date.now() > until) throw new Error("Process condition timed out"); await new Promise((resolve) => setTimeout(resolve, 20)); } }
const command = (script: string) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

it("starts without waiting, redacts bounded output and enforces model session ownership", async () => {
  expect(tools).toHaveProperty("ProcessManager");
  const h = fixture(); h.redactor.remember("fixture", "secret-0123456789-abcdef");
  const process_ = await h.manager.start({ sessionId: "owner", command: command('console.log("secret-0123456789-abcdef");setInterval(()=>{},1000)') });
  expect(process_.state).toBe("running");
  await eventually(() => h.manager.output(process_.id, "owner").output.includes("[redacted:"));
  expect(h.manager.output(process_.id, "owner").output).not.toContain("secret-0123456789-abcdef");
  expect(() => h.manager.output(process_.id, "other")).toThrow(/not found|owner/i);
  await expect(h.manager.stop(process_.id, "other")).rejects.toThrow(/not found|owner/i);
  expect(await h.manager.list("other")).toEqual([]);
  expect((await h.manager.stop(process_.id, "owner")).state).toBe("stopped");
});

it("applies capped timeouts, session cleanup and explicit user keep without turn-end binding", async () => {
  const h = fixture({ defaultTimeoutSec: 1, maxTimeoutSec: 1 });
  const timed = await h.manager.start({ sessionId: "timeout", command: command("setInterval(()=>{},1000)"), timeoutSec: 99 });
  await eventually(() => h.manager.output(timed.id).process.state === "timed_out");
  const owned = await h.manager.start({ sessionId: "ending", command: command("setInterval(()=>{},1000)") });
  const kept = await h.manager.start({ sessionId: "ending", command: command("setInterval(()=>{},1000)"), keep: true });
  await h.manager.endSession("ending");
  expect(h.manager.output(owned.id).process.state).toBe("stopped"); expect(h.manager.output(kept.id).process.state).toBe("running");
  await expect(h.manager.start({ sessionId: "ending", command: "echo late" })).rejects.toThrow(/ended/i);
  await h.manager.close(); expect(h.manager.output(kept.id).process.state).toBe("stopped");
});

it("refuses escaped working directories and aborts pending starts before spawning", async () => {
  const h = fixture(); mkdirSync(path.join(h.root, "child"));
  await expect(h.manager.start({ sessionId: "owner", command: "echo never", cwd: ".." })).rejects.toThrow(/workspace/i);
  const controller = new AbortController(); controller.abort();
  await expect(h.manager.start({ sessionId: "owner", command: "echo never" }, controller.signal)).rejects.toThrow(/cancel|abort/i);
  expect(await h.manager.list()).toEqual([]);
});

it("reads listening ports from the OS table rather than trusting printed URLs", async () => {
  const h = fixture();
  const started = await h.manager.start({ sessionId: "ports", command: command('const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{const fs=require("node:fs");fs.writeFileSync("port.tmp",String(s.address().port));fs.renameSync("port.tmp","port.txt");console.log("Fake URL http://127.0.0.1:1");});') });
  await eventually(() => existsSync(path.join(h.root, "port.txt")));
  const actual = Number(readFileSync(path.join(h.root, "port.txt"), "utf8"));
  const process_ = (await h.manager.list("ports")).find((item) => item.id === started.id)!;
  expect(process_.ports).toContain(actual);
  expect(process_.ports).not.toContain(1);
});

it("invalidates pending starts at session end and begins a fresh lifetime only explicitly", async () => {
  let finish!: () => void;
  const h = fixture({ secrets: { prepare: () => new Promise((resolve) => { finish = () => resolve({ ok: true, value: { command: "echo late", env: {}, names: [] } }); }) } });
  const pending = h.manager.start({ sessionId: "lifetime", command: "echo late" });
  await eventually(() => typeof finish === "function");
  await h.manager.endSession("lifetime"); h.manager.beginSession("lifetime"); finish();
  await expect(pending).rejects.toThrow(/ended/i);
  expect(await h.manager.list()).toEqual([]);
});

it("process tools request the same shell permission and reject model-controlled keep", async () => {
  const h = fixture(), processTools = tools.processTools(h.manager), start = processTools.find((tool) => tool.name === "process_start")!;
  expect(start.permissions?.({ command: "echo safe", cwd: "." })).toEqual([{ kind: "shell", target: "echo safe", cwd: h.root }]);
  const context = { sessionId: "owner", turnId: "turn", callId: "call", idempotencyKey: "key", signal: new AbortController().signal } as Parameters<typeof start.run>[1];
  expect((await start.run({ command: "echo safe", keep: true }, context)).isError).toBe(true);
  expect(await h.manager.list()).toEqual([]);
});

it("bounds retained output while keeping its most recent tail", async () => {
  const h = fixture(), process_ = await h.manager.start({ sessionId: "output", command: command('console.log("x".repeat(200000));console.log("LATEST_OUTPUT_MARKER");') });
  await eventually(() => h.manager.output(process_.id).process.state !== "running");
  const result = h.manager.output(process_.id);
  expect(result.truncated).toBe(true); expect(result.output.length).toBeLessThanOrEqual(100_000); expect(result.output).toContain("LATEST_OUTPUT_MARKER");
});

it("rejects a cwd swapped to an escaping symlink during secret preparation", async () => {
  let finish!: () => void;
  const h = fixture({ secrets: { prepare: () => new Promise((resolve) => { finish = () => resolve({ ok: true, value: { command: "echo never", env: {}, names: [] } }); }) } });
  const child = path.join(h.root, "child"), outside = realpathSync(mkdtempSync(path.join(tmpdir(), "process-outside-"))); mkdirSync(child);
  try {
    const pending = h.manager.start({ sessionId: "owner", command: "echo never", cwd: "child" });
    await eventually(() => typeof finish === "function"); rmSync(child, { recursive: true }); symlinkSync(outside, child, "junction"); finish();
    await expect(pending).rejects.toThrow(/cwd|workspace/i); expect(await h.manager.list()).toEqual([]);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});
