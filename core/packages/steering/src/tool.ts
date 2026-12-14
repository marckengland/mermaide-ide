// The `steering_load` tool (design: "auto: only the name and description go in an index. The
// model loads the full file with the steering_load tool"). Read-only; its output is the steering
// file as it would appear in the system prompt, so it isn't labeled untrusted (`trustedOutput`).
import type { Tool } from "@mermaide/engine";
import { STEERING_LOAD, type SteeringEngine } from "./steering.ts";

export function steeringLoadTool(steering: SteeringEngine): Tool {
  return {
    name: STEERING_LOAD,
    description: "Load one steering file listed in the steering index, by its name. Its guidance then applies to the task, like the steering in the system prompt.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "The steering file's name, as the steering index lists it." } },
      required: ["name"],
      additionalProperties: false,
    },
    effect: "read-only",
    timeoutMs: 10_000,
    trustedOutput: true,
    run: (args) => {
      const name = typeof args === "object" && args !== null && "name" in args && typeof args.name === "string" ? args.name : undefined;
      if (name === undefined || name.trim() === "") return Promise.resolve({ output: `The ${STEERING_LOAD} tool takes {"name": "…"}, a name from the steering index.`, isError: true });
      const loaded = steering.load(name);
      return Promise.resolve(loaded.ok ? { output: loaded.text } : { output: loaded.message, isError: true });
    },
  };
}
