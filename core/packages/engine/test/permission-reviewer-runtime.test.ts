import { expect, it } from "vitest";
import { defaultIds } from "../src/index.ts";
import { Semaphore } from "../src/turn/concurrency.ts";
import { ToolCallRuntime } from "../src/turn/tool-runtime.ts";
import { tool } from "./support/scripted.ts";

it("rechecks authority after waiting for a process slot and releases a held call's locks", async () => {
  const slots = new Semaphore(1), release = await slots.acquire(), ids = defaultIds(Date.now);
  let admitted = false, valid = true, runs = 0;
  const runtime = new ToolCallRuntime({ signal: new AbortController().signal, processSlots: slots, clock: Date.now, admit: async () => { admitted = true; return true; }, beforeRun: () => valid });
  const action = tool({ name: "write", effect: "idempotent", usesProcess: true, run: async () => { runs++; return { output: "written" }; } });
  const invocation = { tool: action, name: action.name, args: {}, context: { sessionId: ids.session(), turnId: ids.turn(), callId: "runtime-review-call", idempotencyKey: "runtime-review-key", agent: "build", model: null } };
  const pending = runtime.run(invocation);
  while (!admitted) await Promise.resolve();
  valid = false; release();
  expect(await pending).toEqual({ kind: "held" }); expect(runs).toBe(0); expect(slots.available).toBe(1);
  valid = true;
  expect(await runtime.run(invocation)).toMatchObject({ kind: "completed", output: "written" }); expect(runs).toBe(1); expect(slots.available).toBe(1);
});
