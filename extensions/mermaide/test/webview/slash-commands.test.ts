import { describe, expect, it } from "vitest";
import { commandChoices, commandTrigger, completeCommand } from "../../webview/chat/commands.ts";

const commands = [
  { name: "model", description: "Switch model", source: "builtin", usage: "/model [model]", requiresSession: false },
  { name: "mcp", description: "Show MCP server status", source: "builtin", usage: "/mcp", requiresSession: false },
  { name: "review", description: "Run the review agent", source: "builtin", usage: "/review [prompt]", requiresSession: false },
] as const;

describe("slash-command completion", () => {
  it("offers commands only for the leading command token at the caret", () => {
    expect(commandTrigger("/mo", 3)).toEqual({ start: 0, query: "mo" });
    expect(commandTrigger("  /", 3)).toEqual({ start: 2, query: "" });
    for (const value of ["see /model", "https://example.com/", "/model fake/model", "path/to/file"]) expect(commandTrigger(value, value.length)).toBeUndefined();
  });
  it("filters the Core catalogue by command and description without changing its provenance", () => {
    expect(commandChoices(commands, "m").map((entry) => entry.name)).toEqual(["model", "mcp"]);
    expect(commandChoices(commands, "agent")).toEqual([commands[2]]);
    expect(commandChoices(commands, "missing")).toEqual([]);
  });
  it("completes the command token and preserves arguments after the caret", () => {
    expect(completeCommand("/mo", { start: 0, query: "mo" }, 3, "model")).toBe("/model ");
    expect(completeCommand("  /mo fake/model", { start: 2, query: "mo" }, 5, "model")).toBe("  /model fake/model");
  });
});
