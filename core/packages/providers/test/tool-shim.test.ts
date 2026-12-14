// Copyright the goose authors (block/goose; the project carries no copyright line of its own)
// SPDX-License-Identifier: Apache-2.0
// Ported from: block/goose@04ed836c8cde23e540cc77d256992e00be99298b crates/goose/src/providers/toolshim.rs
//
// Modified by the Mermaide contributors: tests for tool-shim.ts (task 2.4b, R12.9). The fixtures
// marked "goose" are toolshim.rs's own tests, with the same inputs and expectations, translated
// from Rust to vitest. The rest are ours.
import type { ToolSpec } from "@mermaide/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkArguments, escapeInvalidBackslashes, interpretToolCalls, parseShimToolCalls, resolveToolName, shimHistory, shimSystemPrompt, type ToolInterpreter } from "../src/index.ts";

const tool = (name: string, inputSchema: Record<string, unknown> = { type: "object", properties: {} }): ToolSpec => ({ name, description: `${name} tool`, inputSchema });
const shell = tool("shell", { type: "object", properties: { command: { type: "string" } }, required: ["command"] });

describe("parsing tool calls out of text", () => {
  it("goose: parses Kimi's tokenized tool calls", () => {
    const content = '<|tool_calls_section_begin|> <|tool_call_begin|> functions.shell:0 <|tool_call_argument_begin|> {"command":"cat Cargo.toml"} <|tool_call_end|> <|tool_calls_section_end|>';
    expect(parseShimToolCalls(content, [shell])).toEqual({ calls: [{ name: "shell", args: { command: "cat Cargo.toml" } }], rejected: [], text: "" });
  });

  it("goose: parses an inline JSON tool directive", () => {
    const content = 'Using tool: shell\n{\n  "name": "shell",\n  "arguments": {\n    "command": "type Cargo.toml"\n  }\n}';
    expect(parseShimToolCalls(content, [shell])).toEqual({ calls: [{ name: "shell", args: { command: "type Cargo.toml" } }], rejected: [], text: "" });
  });

  it("goose: tolerates Windows paths with unescaped backslashes", () => {
    const tree = tool("tree", { type: "object", properties: { path: { type: "string" }, depth: { type: "integer" } } });
    const content = '<|tool_calls_section_begin|> <|tool_call_begin|> functions.tree:0 <|tool_call_argument_begin|> {"path": "C:\\Users\\eugen\\programmazione\\goose-fork", "depth": 1} <|tool_call_end|> <|tool_calls_section_end|>';
    expect(parseShimToolCalls(content, [tree]).calls).toEqual([{ name: "tree", args: { path: "C:\\Users\\eugen\\programmazione\\goose-fork", depth: 1 } }]);
    expect(escapeInvalidBackslashes('{"a":"C:\\U"}')).toBe('{"a":"C:\\\\U"}');
  });

  it("goose: parses a tokenized call without the argument marker, resolving a dotted name to __", () => {
    const content = '<|tool_calls_section_begin|> <|tool_call_begin|> functions.Nadirclawusage.usageSummary:1  {"period": "24h"} <|tool_call_end|> <|tool_calls_section_end|>';
    expect(parseShimToolCalls(content, [tool("Nadirclawusage__usageSummary")]).calls).toEqual([{ name: "Nadirclawusage__usageSummary", args: { period: "24h" } }]);
  });

  it("goose: strips malformed markers and JSON-looking directives from the text", () => {
    const garbled = parseShimToolCalls("Here is the result.\n<|tool_calls_section_begin|> <|tool_call_begin|> functions.shell:0 GARBAGE <|tool_call_end|> <|tool_calls_section_end|>", [shell]);
    expect(garbled).toEqual({ calls: [], rejected: [], text: "Here is the result." });
  });

  it("resolves names the way goose does: exact, then without prefixes, then a unique __suffix", () => {
    const tools = [tool("read_file"), tool("mcp__github__create_issue"), tool("a__search"), tool("b__search")];
    expect(resolveToolName(" functions.read_file:3 ", tools)).toBe("read_file");
    expect(resolveToolName("create_issue", tools)).toBe("mcp__github__create_issue");
    expect(resolveToolName("github.create_issue", tools)).toBe("mcp__github__create_issue");
    expect(resolveToolName("search", tools)).toBeUndefined();
    expect(resolveToolName("delete_everything", tools)).toBeUndefined();
  });

  it("keeps the explanation around a directive, and repairs nearly-JSON arguments", () => {
    const content = "Let me look.\n\nUsing tool: shell\n{\"name\": \"shell\", \"arguments\": {\"command\": 'ls -la',}}\n\nThen I'll decide.";
    expect(parseShimToolCalls(content, [shell])).toEqual({ calls: [{ name: "shell", args: { command: "ls -la" } }], rejected: [], text: "Let me look.\n\nThen I'll decide." });
  });

  it("checks every call against its tool's schema", () => {
    const edit = tool("edit", { type: "object", properties: { path: { type: "string" }, mode: { enum: ["replace", "append"] }, line: { type: "integer" } }, required: ["path"], additionalProperties: false });
    expect(checkArguments({ path: "a" }, edit.inputSchema)).toBeUndefined();
    expect(checkArguments({}, edit.inputSchema)).toBe('missing required "path"');
    expect(checkArguments({ path: 1 }, edit.inputSchema)).toBe('"path" should be string');
    expect(checkArguments({ path: "a", mode: "delete" }, edit.inputSchema)).toContain('"mode" should be one of');
    expect(checkArguments({ path: "a", line: 1.5 }, edit.inputSchema)).toBe('"line" should be integer');
    expect(checkArguments({ path: "a", extra: true }, edit.inputSchema)).toBe('unknown argument "extra"');
    expect(parseShimToolCalls('{"name": "edit", "arguments": {"mode": "replace"}}', [edit])).toMatchObject({ calls: [], rejected: [{ name: "edit", reason: 'missing required "path"' }] });
  });

  it("ignores JSON that isn't a call to a declared tool", () => {
    expect(parseShimToolCalls('The config is {"name": "x", "arguments": {}} and {"a": 1}.', [shell])).toEqual({ calls: [], rejected: [], text: 'The config is {"name": "x", "arguments": {}} and {"a": 1}.' });
  });

  it("property: every parsed call names a declared tool and passes its schema", () => {
    const tools = [shell, tool("read_file", { type: "object", properties: { path: { type: "string" } }, required: ["path"] })];
    const directive = fc.record({ name: fc.constantFrom("shell", "read_file", "functions.shell:0", "nope"), arguments: fc.dictionary(fc.constantFrom("command", "path", "x"), fc.oneof(fc.string(), fc.integer())) }).map((value) => JSON.stringify(value));
    fc.assert(
      fc.property(fc.array(fc.oneof(directive, fc.string()), { maxLength: 6 }), (pieces) => {
        const parsed = parseShimToolCalls(pieces.join("\n"), tools);
        for (const call of parsed.calls) {
          const spec = tools.find((candidate) => candidate.name === call.name);
          expect(spec).toBeDefined();
          if (spec) expect(checkArguments(call.args, spec.inputSchema)).toBeUndefined();
        }
      }),
    );
  });
});

describe("the interpreter stage", () => {
  // goose: FailingInterpreter — the interpreter isn't called when a direct parse succeeds.
  it("isn't called when the parsers find a call", async () => {
    const failing: ToolInterpreter = () => Promise.reject(new Error("interpreter should not be called"));
    const parsed = await interpretToolCalls('<|tool_call_begin|> functions.shell:0 <|tool_call_argument_begin|> {"command":"pwd"} <|tool_call_end|>', [shell], failing);
    expect(parsed.calls).toEqual([{ name: "shell", args: { command: "pwd" } }]);
  });

  it("turns prose into calls when the parsers find nothing, still checking the schema", async () => {
    const interpreter: ToolInterpreter = async (text) => (text.includes("list") ? [{ name: "shell", args: { command: "ls" } }, { name: "shell", args: {} }] : []);
    const parsed = await interpretToolCalls("I should list the files.", [shell], interpreter);
    expect(parsed.calls).toEqual([{ name: "shell", args: { command: "ls" } }]);
    expect(parsed.rejected).toEqual([{ name: "shell", reason: 'missing required "command"' }]);
    expect((await interpretToolCalls("Nothing to do.", [shell], interpreter)).calls).toEqual([]);
  });
});

describe("shim prompts", () => {
  it("goose: describes each tool with its compact schema, and asks for one JSON call at a time", () => {
    const prompt = shimSystemPrompt("You are a coding agent.", [shell]);
    expect(prompt.startsWith("You are a coding agent.\n\nTool Name: shell\nSchema: ")).toBe(true);
    expect(prompt).toContain('Schema: {"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}');
    expect(prompt).toContain('Description: "shell tool"');
    expect(prompt).toContain("do one step and tool call at a time");
  });

  it("goose: rewrites past tool calls and results as text", () => {
    const history = shimHistory([
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool-call", callId: "c1", name: "shell", args: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool-result", callId: "c1", output: "a.txt", isError: false }, { type: "tool-result", callId: "c2", output: "denied", isError: true }] },
    ]);
    expect(history).toEqual([
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "text", text: 'Using tool: shell\n{\n  "name": "shell",\n  "arguments": {\n  "command": "ls"\n}\n}' }] },
      { role: "user", content: [{ type: "text", text: "Tool result:\na.txt" }, { type: "text", text: "Tool error: denied" }] },
    ]);
  });
});
