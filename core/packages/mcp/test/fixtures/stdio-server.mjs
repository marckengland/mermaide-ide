// A real MCP server over stdio, built on the SDK's server, for the manager's tests.
// Tools: echo (returns its text), token (returns FIXTURE_TOKEN from its environment), fail (an
// error result), and exit (the process exits, as a crashing server would).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "1.0.0" });
server.registerTool("echo", { description: "Echo the text back.", inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: "text", text }] }));
server.registerTool("token", { description: "Return FIXTURE_TOKEN." }, async () => ({ content: [{ type: "text", text: `token=${process.env.FIXTURE_TOKEN ?? "(unset)"} arg=${process.argv[2] ?? ""}` }] }));
server.registerTool("fail", { description: "Always fails." }, async () => ({ content: [{ type: "text", text: "it broke" }], isError: true }));
server.registerTool("exit", { description: "Exit the process." }, async () => {
  process.stderr.write("fixture: exiting on request\n");
  setTimeout(() => process.exit(3), 10);
  return { content: [{ type: "text", text: "bye" }] };
});
await server.connect(new StdioServerTransport());
