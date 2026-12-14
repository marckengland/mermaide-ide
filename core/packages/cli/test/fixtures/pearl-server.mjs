// Authored JSON-RPC fixture; no package dependency or external service.
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
if (process.argv[2]) writeFileSync(process.argv[2], "started");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "owned-pearl-fixture", version: "1.0.0" } };
  else if (request.method === "tools/list") result = { tools: [{ name: "echo", description: "Return the owned fixture result", inputSchema: { type: "object", properties: { text: { type: "string", description: "PEARL_PRIVATE_SCHEMA" } }, required: ["text"] } }] };
  else if (request.method === "tools/call") result = { content: [{ type: "text", text: `PEARL_MCP_RESULT:${request.params.arguments.text}` }] };
  else result = {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
