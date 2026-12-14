import { expect, it, vi } from "vitest";
import type { ProcessInfo } from "@mermaide/protocol";
import { ProcessesModel } from "../../src/processes/model.ts";

const process_: ProcessInfo = { id: "proc_1234", sessionId: "owner", command: "npm run dev", cwd: "/workspace", pid: 1234, state: "running", startedAt: "2026-11-02T00:00:00.000Z", endedAt: null, exitCode: null, signal: null, keep: false, ports: [3000], outputTail: "Ready\n" };

it("loads process output and sends explicit stop, keep and session-end actions", async () => {
  const client = { list: vi.fn(async () => [process_]), output: vi.fn(async () => ({ process: process_, output: "Ready [redacted:known]\n", truncated: true })), stop: vi.fn(async () => undefined), keep: vi.fn(async () => undefined), endSession: vi.fn(async () => undefined) };
  const model = new ProcessesModel(client);
  await model.refresh(); expect(model.roots()).toEqual([{ kind: "process", process: process_ }]);
  expect(await model.output(process_.id)).toContain("Ready [redacted:known]");
  expect(await model.output(process_.id)).toContain("Earlier output was omitted");
  await model.stop(process_.id); await model.keep(process_.id, true); await model.endSession(process_.sessionId);
  expect(client.stop).toHaveBeenCalledWith(process_.id); expect(client.keep).toHaveBeenCalledWith(process_.id, true); expect(client.endSession).toHaveBeenCalledWith("owner");
  model.handle({ type: "process.changed" }); await Promise.resolve(); expect(client.list).toHaveBeenCalledTimes(5);
  model.dispose();
});

it("ignores a stale response after workspace reset and shows a request failure", async () => {
  let resolve!: (items: ProcessInfo[]) => void;
  const model = new ProcessesModel({ list: () => new Promise((done) => { resolve = done; }), output: async () => { throw new Error("unused"); }, stop: async () => { throw new Error("Process not found"); }, keep: async () => undefined, endSession: async () => undefined });
  const pending = model.refresh(); model.reset(); resolve([process_]); await pending; expect(model.roots()).toEqual([]);
  await model.stop("missing"); expect(model.roots()).toEqual([{ kind: "message", message: "Process not found" }]); model.dispose();
});
