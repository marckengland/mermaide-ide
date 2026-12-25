// Task 1.8: the bridge against a real Core process (run from source on this Node).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CoreState, HostToWebview } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { restartDelayMs } from "../src/bridge/backoff.ts";
import { CoreBridge } from "../src/bridge/bridge.ts";
import { WebviewRelay } from "../src/bridge/relay.ts";
import { SseParser } from "../src/bridge/sse.ts";
import { CoreSupervisor, type CoreLaunch } from "../src/bridge/supervisor.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "core", "packages", "cli", "src", "main.ts");
const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mermaide-ext-${name}-`));
  dirs.push(dir);
  return dir;
};
const launch = (workspace = tempDir("ws"), dataDir = tempDir("data")): CoreLaunch => ({ node: process.execPath, entry: [main], workspace, dataDir });

const until = async (check: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

describe("SseParser", () => {
  it("parses frames split across chunks, with CRLF, comments, and multi-line data", () => {
    const parser = new SseParser();
    expect(parser.push("id: a-1\r\nevent: x\r\ndata: {\"a\":")).toEqual([]);
    expect(parser.push("1}\r\n\r\n: keepalive\n\ndata: one\ndata: two\n\n")).toEqual([
      { id: "a-1", event: "x", data: '{"a":1}' },
      { id: undefined, event: "message", data: "one\ntwo" },
    ]);
  });
});

describe("restart backoff", () => {
  it("is 1 s, 2 s, 4 s, … capped at 30 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(restartDelayMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe("CoreSupervisor", () => {
  it("starts the Core, reports it healthy with a working client, and restarts it after kill -9", async () => {
    const states: CoreState[] = [];
    const supervisor = new CoreSupervisor({ launch: launch(), onState: (state) => states.push(state), onReady: () => undefined, onLog: () => undefined, restartDelay: () => 50 });
    cleanups.push(() => supervisor.stop());
    supervisor.start();
    await until(() => supervisor.state.kind === "healthy", "healthy");
    const first = supervisor.core;
    expect(await first?.client.call("health", {})).toMatchObject({ ok: true, value: { healthy: true, protocol: 1 } });
    const firstPid = supervisor.pid;

    process.kill(firstPid ?? 0, "SIGKILL");
    await until(() => states.some((state) => state.kind === "restarting"), "restarting");
    await until(() => supervisor.state.kind === "healthy" && supervisor.pid !== firstPid, "healthy again");
    expect(states.map((state) => state.kind)).toEqual(["starting", "healthy", "restarting", "starting", "healthy"]);
    // Windows has no signals: a killed process reports exit code 1 and no signal.
    expect(states[2]).toMatchObject({ kind: "restarting", attempt: 1, reason: process.platform === "win32" ? "exited with code 1" : "killed by SIGKILL" });
    expect(supervisor.core?.token).not.toBe(first?.token);
    expect(await supervisor.core?.client.call("health", {})).toMatchObject({ ok: true });
    // The old token doesn't work on the new Core.
    const stale = await fetch(`${supervisor.core?.baseUrl ?? ""}/v1/health`, { headers: { authorization: `Bearer ${first?.token ?? ""}` } });
    expect(stale.status).toBe(401);
  }, 60_000);

  it("doesn't restart when another Core owns the folder, and says why", async () => {
    const shared = launch();
    const first = new CoreSupervisor({ launch: shared, onState: () => undefined, onReady: () => undefined, onLog: () => undefined });
    cleanups.push(() => first.stop());
    first.start();
    await until(() => first.state.kind === "healthy", "first healthy");
    const states: CoreState[] = [];
    const second = new CoreSupervisor({ launch: shared, onState: (state) => states.push(state), onReady: () => undefined, onLog: () => undefined, restartDelay: () => 10 });
    cleanups.push(() => second.stop());
    second.start();
    await until(() => second.state.kind === "failed", "second failed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(states.map((state) => state.kind)).toEqual(["starting", "failed"]);
    expect(second.state).toEqual({ kind: "failed", reason: "Another Mermaide Core is already running for this folder" });
  }, 60_000);

  it("stop() ends the Core and nothing restarts it", async () => {
    const supervisor = new CoreSupervisor({ launch: launch(), onState: () => undefined, onReady: () => undefined, onLog: () => undefined, restartDelay: () => 10 });
    supervisor.start();
    await until(() => supervisor.state.kind === "healthy", "healthy");
    const pid = supervisor.pid ?? 0;
    await supervisor.stop();
    expect(supervisor.state.kind).toBe("stopped");
    expect(() => process.kill(pid, 0)).toThrow();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(supervisor.state.kind).toBe("stopped");
  }, 60_000);

  it("stop() force-kills a Core that ignores its stdin closing (and SIGTERM)", async () => {
    // A stand-in Core: a valid handshake, then it ignores EOF on stdin and every signal it can.
    const stubborn = [
      "process.stdin.resume();",
      "process.on('SIGTERM', () => undefined);",
      "process.stdout.write(JSON.stringify({ port: 1, version: 'stub', protocol: 1, pid: process.pid }) + '\\n');",
      "setInterval(() => undefined, 1000);",
    ].join("");
    const logs: string[] = [];
    const supervisor = new CoreSupervisor({ launch: { node: process.execPath, entry: ["-e", stubborn], workspace: tempDir("ws") }, onState: () => undefined, onReady: () => undefined, onLog: (line) => logs.push(line), stopGraceMs: 300 });
    supervisor.start();
    await until(() => supervisor.state.kind === "healthy", "healthy");
    const pid = supervisor.pid ?? 0;
    const began = performance.now();
    await supervisor.stop();
    expect(performance.now() - began).toBeGreaterThanOrEqual(250);
    expect(supervisor.state.kind).toBe("stopped");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(logs).toContain("[supervisor] the Core didn't stop within 300 ms; killing it");
  }, 60_000);

  it("a Core that can't start is retried with backoff and reports the failure", async () => {
    const states: CoreState[] = [];
    const logs: string[] = [];
    const supervisor = new CoreSupervisor({
      launch: { node: process.execPath, entry: ["-e", "process.exit(7)"], workspace: tempDir("ws") },
      onState: (state) => states.push(state),
      onReady: () => undefined,
      onLog: (line) => logs.push(line),
      restartDelay: () => 20,
    });
    cleanups.push(() => supervisor.stop());
    supervisor.start();
    await until(() => states.filter((state) => state.kind === "restarting").length >= 3, "three restarts");
    expect(states.filter((state) => state.kind === "restarting").map((state) => (state.kind === "restarting" ? state.attempt : 0)).slice(0, 3)).toEqual([1, 2, 3]);
    expect(logs.some((line) => line.includes("exited with code 7"))).toBe(true);
  }, 60_000);
});

describe("CoreBridge", () => {
  it("relays subscribed events to webviews, and tells them to refetch after the Core restarts", async () => {
    const bridge = new CoreBridge({ launch: launch(), onLog: () => undefined, restartDelay: () => 50 });
    cleanups.push(() => bridge.dispose());
    const received: HostToWebview[] = [];
    const port = { postMessage: (message: HostToWebview) => (received.push(message), true) };
    bridge.relay.attach(port);
    bridge.relay.receive(port, { type: "subscribe", events: ["session.created"] });
    bridge.start();
    await until(() => bridge.state.kind === "healthy", "healthy");
    // Give the event stream a moment to connect before creating the session.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await bridge.core?.client.call("createSession", { body: { title: "one" } });
    await until(() => received.some((message) => message.type === "core.event"), "first event");

    process.kill(bridge.pid ?? 0, "SIGKILL");
    await until(() => received.some((message) => message.type === "core.reset"), "reset after restart");
    await until(() => bridge.state.kind === "healthy", "healthy again");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await bridge.core?.client.call("createSession", { body: { title: "two" } });
    await until(() => received.filter((message) => message.type === "core.event").length === 2, "second event");
    const kinds = received.map((message) => (message.type === "core.status" ? `status:${message.state.kind}` : message.type));
    expect(kinds).toContain("status:restarting");
    expect(kinds.indexOf("core.reset")).toBeGreaterThan(kinds.indexOf("status:restarting"));
  }, 60_000);
});

describe("WebviewRelay", () => {
  it("drops malformed webview messages and only forwards subscribed event types", () => {
    const rejected: string[] = [];
    const relay = new WebviewRelay({ onRejected: (detail) => rejected.push(detail) });
    const received: HostToWebview[] = [];
    const port = { postMessage: (message: HostToWebview) => (received.push(message), true) };
    relay.attach(port);
    relay.receive(port, { type: "subscribe", events: "everything" });
    relay.receive(port, { type: "rm -rf" });
    expect(rejected).toHaveLength(2);
    relay.receive(port, { type: "subscribe", events: ["turn.delta"] });
    const at = "2026-09-26T12:00:00.000Z";
    relay.publish({ seq: 1, schemaVersion: 1, type: "session.created", at, data: {} });
    relay.publish({ seq: 2, schemaVersion: 1, type: "turn.delta", at, data: {} });
    expect(received.map((message) => message.type)).toEqual(["core.status", "core.event"]);
  });
});

it("holds the native maintenance lifecycle offline and restarts even when the operation fails", async () => {
  const bridge = new CoreBridge({ launch: launch(), onLog: () => undefined, restartDelay: () => 50 });
  cleanups.push(() => bridge.dispose()); bridge.start(); await until(() => bridge.state.kind === "healthy", "healthy");
  const pid = bridge.pid;
  await expect(bridge.maintenance(async () => {
    expect(bridge.pid).toBeUndefined(); expect(bridge.state.kind).toBe("stopped");
    await expect(bridge.maintenance(async () => undefined)).rejects.toThrow(/maintenance/i);
    throw new Error("isolated maintenance fixture");
  })).rejects.toThrow("isolated maintenance fixture");
  // Accept a recovery operation immediately, while the previous fence is still
  // starting its replacement Core. It must acquire a fresh fence before mutation.
  expect(await bridge.maintenance(async () => {
    expect(bridge.pid).toBeUndefined(); expect(bridge.state.kind).toBe("stopped");
    return "recovered";
  })).toBe("recovered");
  await until(() => bridge.state.kind === "healthy", "healthy after maintenance"); expect(bridge.pid).not.toBe(pid);
}, 60000);
