// Fault-injection worker. Runs one turn against a real SQLite file until it reaches the
// scenario's crash point, prints a JSON line, and waits to be killed with SIGKILL.
// Usage: node worker.ts <scenario> <dir>
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelEvent } from "../../src/index.ts";
import { appendTool, call, forever, harness, ScriptedModel, text, tool, toolCalls, type ScriptStep } from "../support/scripted.ts";

export type Scenario = "mid-stream" | "mid-side-effect" | "mid-read" | "after-side-effect";

const [scenario, dir] = process.argv.slice(2) as [Scenario | undefined, string | undefined];
if (!scenario || !dir) {
  process.stderr.write("usage: worker.ts <scenario> <dir>\n");
  process.exit(2);
}

let turnId = "";
let sessionId = "";
const crashPoint = (marker: string): Promise<never> => {
  process.stdout.write(`${JSON.stringify({ ready: marker, turnId, sessionId })}\n`);
  return forever();
};

const writes = join(dir, "writes.log");
const reads = join(dir, "reads.log");
const write = appendTool("write_note", writes, scenario === "mid-side-effect" ? () => crashPoint("in side-effect tool") : undefined);
const read = tool({
  name: "read_note",
  effect: "read-only",
  run: async () => {
    appendFileSync(reads, "read\n");
    if (scenario === "mid-read") await crashPoint("in read-only tool");
    return { output: "note contents" };
  },
});

const hangingStream = (marker: string, events: readonly ModelEvent[]): ScriptStep =>
  async function* () {
    for (const event of events) yield event;
    await crashPoint(marker);
  };

const scripts: Record<Scenario, readonly ScriptStep[]> = {
  "mid-stream": [hangingStream("mid-stream", [text("partial answer that must not be saved")])],
  "mid-side-effect": [[call("w1", "write_note", { note: "hello" }), toolCalls]],
  "mid-read": [[call("r1", "read_note"), toolCalls]],
  "after-side-effect": [[call("w1", "write_note", { note: "hello" }), toolCalls], hangingStream("calling the model after the write", [])],
};

const h = harness({ path: join(dir, "core.db"), model: new ScriptedModel(scripts[scenario]), tools: [write, read] });
sessionId = h.sessionId;
const submitted = h.engine.turns.submit(h.sessionId, { prompt: "write a note" });
if (!submitted.ok) {
  process.stderr.write(`${submitted.error.message}\n`);
  process.exit(1);
}
turnId = submitted.value.id;
