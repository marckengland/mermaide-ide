// Fault-injection harness (task 1.5): real process kills, real HTTP failures, a real full disk
// (in turns.test.ts). Each scenario checks that recovery is correct and that no side effect runs twice.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionId, TurnId } from "@mermaide/protocol";
import { wrapUntrusted } from "@mermaide/policy";
import { afterEach, describe, expect, it } from "vitest";
import { CRASH_REPAIR_CONTENT, type ModelEvent } from "../src/index.ts";
import type { Scenario } from "./fault/worker.ts";
import { HttpSseModel } from "./support/http-model.ts";
import { appendTool, call, harness, ScriptedModel, stop, text, tool } from "./support/scripted.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
const servers: Server[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-fault-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lines = (path: string): string[] => {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

/** Run the worker until it reports its crash point, then SIGKILL it. */
async function crashAt(scenario: Scenario, dir: string): Promise<{ turnId: TurnId; sessionId: SessionId }> {
  const child = spawn(process.execPath, [join(here, "fault", "worker.ts"), scenario, dir], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const ready = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker never reached its crash point.\nstdout: ${stdout}\nstderr: ${stderr}`)), 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const line = stdout.split("\n").find((candidate) => candidate.startsWith("{"));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    void exited.then(({ code }) => reject(new Error(`worker exited early with ${String(code)}.\nstderr: ${stderr}`)));
  });
  child.kill("SIGKILL");
  const exit = await exited;
  expect(exit.code === null || exit.code !== 0).toBe(true);
  if (typeof ready !== "object" || ready === null || !("turnId" in ready) || !("sessionId" in ready)) throw new Error(`bad ready line: ${stdout}`);
  return { turnId: TurnId.parse(ready.turnId), sessionId: SessionId.parse(ready.sessionId) };
}

/** The tools the worker had, writing to the same logs, for the process that recovers. */
const recoveryTools = (dir: string) => [
  appendTool("write_note", join(dir, "writes.log")),
  tool({
    name: "read_note",
    effect: "read-only",
    run: async () => {
      appendFileSync(join(dir, "reads.log"), "read\n");
      return { output: "note contents" };
    },
  }),
];

describe("kill -9", () => {
  it("mid-stream: the turn calls the model again and the lost partial output is never saved", async () => {
    const dir = tempDir();
    const { turnId, sessionId } = await crashAt("mid-stream", dir);
    const model = new ScriptedModel([[text("done"), stop]]);
    const h = harness({ path: join(dir, "core.db"), sessionId, model, tools: recoveryTools(dir) });
    expect(h.store.getTurn(turnId)?.state).toBe("calling_model");
    expect(h.engine.turns.recover()).toEqual({ resumed: [turnId], interrupted: [] });
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(turnId)?.state).toBe("completed");
    expect(h.store.history(sessionId)).toEqual([
      { role: "user", content: [{ type: "text", text: "write a note" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
    h.db.close();
  }, 30_000);

  it("mid side-effect tool: the turn stops at interrupted, and resume never runs the tool again", async () => {
    const dir = tempDir();
    const { turnId, sessionId } = await crashAt("mid-side-effect", dir);
    expect(lines(join(dir, "writes.log"))).toHaveLength(1);
    const model = new ScriptedModel([[text("The write may have happened; checking."), stop]]);
    const h = harness({ path: join(dir, "core.db"), sessionId, model, tools: recoveryTools(dir) });
    expect(h.engine.turns.recover()).toEqual({ resumed: [], interrupted: [turnId] });
    expect(h.store.getTurn(turnId)).toMatchObject({ state: "interrupted", error: expect.stringContaining("write_note may have partly run") });
    expect(h.store.toolCallsForTurn(turnId).map((c) => c.status)).toEqual(["interrupted"]);
    // Recovering again changes nothing.
    expect(h.engine.turns.recover()).toEqual({ resumed: [], interrupted: [] });

    expect(h.engine.turns.resume(turnId).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(turnId)?.state).toBe("completed");
    expect(lines(join(dir, "writes.log"))).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool-result", callId: "w1", output: CRASH_REPAIR_CONTENT, isError: true }] });
    h.db.close();
  }, 30_000);

  it("mid read-only tool: the call is re-run automatically", async () => {
    const dir = tempDir();
    const { turnId, sessionId } = await crashAt("mid-read", dir);
    const model = new ScriptedModel([[text("read it"), stop]]);
    const h = harness({ path: join(dir, "core.db"), sessionId, model, tools: recoveryTools(dir) });
    expect(h.engine.turns.recover()).toEqual({ resumed: [turnId], interrupted: [] });
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(turnId)?.state).toBe("completed");
    expect(lines(join(dir, "reads.log"))).toHaveLength(2);
    expect(model.requests[0]?.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool-result", callId: "r1", output: wrapUntrusted("note contents"), isError: false }] });
    h.db.close();
  }, 30_000);

  it("after a side effect finished: recovery calls the model again and keeps the saved result", async () => {
    const dir = tempDir();
    const { turnId, sessionId } = await crashAt("after-side-effect", dir);
    const model = new ScriptedModel([[text("note written"), stop]]);
    const h = harness({ path: join(dir, "core.db"), sessionId, model, tools: recoveryTools(dir) });
    expect(h.engine.turns.recover()).toEqual({ resumed: [turnId], interrupted: [] });
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(turnId)?.state).toBe("completed");
    expect(lines(join(dir, "writes.log"))).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool-result", callId: "w1", output: wrapUntrusted("write_note done"), isError: false }] });
    h.db.close();
  }, 30_000);
});

type Responder = (request: IncomingMessage, response: ServerResponse) => void;

const sse = (response: ServerResponse, events: readonly unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
};
const respond = {
  ok: (events: readonly ModelEvent[]): Responder => (_request, response) => {
    sse(response, events);
    response.end();
  },
  status: (code: number): Responder => (_request, response) => {
    response.writeHead(code).end();
  },
  /** Headers and some events, then an error event, as providers send for an overload mid-stream. */
  errorAfter: (events: readonly ModelEvent[], status: number): Responder => (_request, response) => {
    sse(response, [...events, { type: "error", status }]);
    response.end();
  },
  /** Kill the socket before sending anything. */
  dropBeforeData: (): Responder => (request) => {
    request.socket.destroy();
  },
  /** Send some events, then kill the socket. */
  dropAfter: (events: readonly ModelEvent[]): Responder => (_request, response) => {
    sse(response, events);
    setTimeout(() => response.socket?.destroy(), 20);
  },
  /** Send headers, then nothing. */
  silent: (): Responder => (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
  },
};

async function provider(responders: readonly Responder[]): Promise<{ url: string; hits: () => number }> {
  const queue = [...responders];
  let hits = 0;
  const server = createServer((request, response) => {
    hits += 1;
    request.resume();
    const next = queue.shift();
    if (next) next(request, response);
    else response.writeHead(500).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/`, hits: () => hits };
}

describe("provider faults over real HTTP", () => {
  it("5xx before any output is retried", async () => {
    const server = await provider([respond.status(503), respond.status(502), respond.ok([text("ok"), stop])]);
    const h = harness({ model: new HttpSseModel(server.url) });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)?.state).toBe("completed");
    expect(server.hits()).toBe(3);
  });

  it("a 5xx error event mid-stream after output fails the turn without a retry, and the partial text is saved once", async () => {
    const server = await provider([respond.errorAfter([text("Half of the ans")], 529)]);
    const h = harness({ model: new HttpSseModel(server.url) });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)).toMatchObject({ state: "failed", error: "HTTP 529" });
    expect(server.hits()).toBe(1);
    expect(h.store.history(h.sessionId)[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Half of the ans" }] });
  });

  it("a network drop before any data is retried", async () => {
    const server = await provider([respond.dropBeforeData(), respond.ok([text("ok"), stop])]);
    const h = harness({ model: new HttpSseModel(server.url) });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)?.state).toBe("completed");
    expect(server.hits()).toBe(2);
  });

  it("a network drop after a side-effect tool call runs the tool once, then continues", async () => {
    const dir = tempDir();
    const log = join(dir, "writes.log");
    const server = await provider([respond.dropAfter([call("w", "write_note", { note: "x" })]), respond.ok([text("done"), stop])]);
    const h = harness({ model: new HttpSseModel(server.url), tools: [appendTool("write_note", log)] });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)?.state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    expect(server.hits()).toBe(2);
  });

  it("a silent provider hits the first-token timeout and is retried", async () => {
    const server = await provider([respond.silent(), respond.ok([text("ok"), stop])]);
    const h = harness({ model: new HttpSseModel(server.url), timeouts: { firstTokenMs: 100 } });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)?.state).toBe("completed");
    expect(server.hits()).toBe(2);
  });

  it("an auth failure is not retried", async () => {
    const server = await provider([respond.status(401)]);
    const h = harness({ model: new HttpSseModel(server.url) });
    const id = h.engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id.value.id)).toMatchObject({ state: "failed", error: "HTTP 401" });
    expect(server.hits()).toBe(1);
  });
});

