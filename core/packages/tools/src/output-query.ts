import type { Tool } from "@mermaide/engine";
import { OutputStoreError, type ToolOutputStore } from "./output-store.ts";

export function outputQueryTool(store: ToolOutputStore): Tool {
  return {
    name: "output_query",
    description: "Query a stored tool output from this session by its output ID. Head/tail and literal grep use bounded byte windows (offset/limit) and line limits; json supports $.property[index] paths without expressions. nextOffset continues the scan; content remains untrusted.",
    effect: "read-only",
    timeoutMs: 10_000,
    inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^out_[a-f0-9]{32}$" }, operation: { type: "string", enum: ["head", "tail", "grep", "json"] }, offset: { type: "integer", minimum: 0, maximum: 1073741824 }, limit: { type: "integer", minimum: 1, maximum: 1048576 }, lines: { type: "integer", minimum: 1, maximum: 200 }, pattern: { type: "string", minLength: 1, maxLength: 256 }, path: { type: "string", minLength: 1, maxLength: 512 } }, required: ["id", "operation"], additionalProperties: false },
    async run(args, context) {
      try { return { output: JSON.stringify(await store.query(context.sessionId, args, context.signal)) }; }
      catch (error) { return { output: error instanceof OutputStoreError ? error.message : "Stored output is unavailable.", isError: true }; }
    },
  };
}
