// Tool names on the wire (task 4.7): providers accept `^[A-Za-z0-9_-]{1,64}$`, so MCP tools'
// `mcp:<server>.<tool>` names are encoded in requests and history, and mapped back on the way in.
import type { HistoryMessage } from "@mermaide/protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fromWireToolName, toPrompt, toTools, wireToolName } from "../src/messages.ts";

describe("wire tool names", () => {
  it("leaves names providers accept alone and encodes the rest", () => {
    expect(wireToolName("read")).toBe("read");
    expect(wireToolName("steering_load")).toBe("steering_load");
    expect(wireToolName("mcp:github.create_issue")).toMatch(/^mcp_github_create_issue_[0-9a-f]{8}$/);
  });

  it("every wire name fits the provider pattern, and two encoded names differ when the names do", () => {
    const fits = (name: string) => /^[A-Za-z0-9_-]{1,64}$/.test(name);
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 120 }), fc.string({ minLength: 1, maxLength: 120 }), (a, b) => {
        expect(fits(wireToolName(a))).toBe(true);
        if (a !== b && !fits(a) && !fits(b)) expect(wireToolName(a)).not.toBe(wireToolName(b));
      }),
    );
  });

  it("encodes definitions and history, and maps a model's call back to the declared tool", () => {
    const tools = [{ name: "mcp:local.echo", description: "echo", inputSchema: { type: "object" } }];
    const wire = wireToolName("mcp:local.echo");
    expect(toTools(tools).map((tool) => tool.name)).toEqual([wire]);
    const history: HistoryMessage[] = [
      { role: "assistant", content: [{ type: "tool-call", callId: "c1", name: "mcp:local.echo", args: {} }] },
      { role: "user", content: [{ type: "tool-result", callId: "c1", output: "hi", isError: false }] },
    ];
    const prompt = toPrompt(undefined, history);
    expect(JSON.stringify(prompt)).not.toContain("mcp:local.echo");
    expect(fromWireToolName(wire, tools)).toBe("mcp:local.echo");
    expect(fromWireToolName("read", tools)).toBe("read");
  });
});
