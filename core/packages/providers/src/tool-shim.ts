// Copyright the goose authors (block/goose; the project carries no copyright line of its own)
// SPDX-License-Identifier: Apache-2.0
// Ported from: block/goose@04ed836c8cde23e540cc77d256992e00be99298b crates/goose/src/providers/toolshim.rs
//
// Modified by the Mermaide contributors: translated from Rust to TypeScript over Mermaide's
// ToolSpec and HistoryMessage types. Taken from toolshim.rs: the three stages (Kimi/Moonshot
// tokenized `<|tool_call_begin|>` markers, then brace-balanced inline `{"name","arguments"}`
// JSON, then an optional interpreter), `resolve_tool_name` (strip `functions.` and `:index`,
// `.` → `__`, a unique `__suffix` match), tolerant JSON (escaping invalid backslashes), the
// marker stripping, `format_tool_info`, `modify_system_prompt_for_tool_json` (its instruction
// text unchanged), and `convert_tool_messages_to_text` (its "Using tool:" and "Tool result:"
// wording unchanged). Changed: arguments that still don't parse get a jsonrepair pass; every
// call is checked against its tool's input schema (R12.9) and dropped with a reason if it
// fails; only the JSON directives are removed from the reply instead of the whole text block;
// the interpreter is a plain function. Not taken: goose's code-mode `execute` alias handling,
// and the Ollama and llama.cpp interpreters (a Mermaide interpreter would be a model role).
import type { ToolSpec } from "@mermaide/engine";
import type { ContentPart, HistoryMessage } from "@mermaide/protocol";
import { jsonrepair } from "jsonrepair";

const TOOL_CALLS_SECTION_BEGIN = "<|tool_calls_section_begin|>";
const TOOL_CALLS_SECTION_END = "<|tool_calls_section_end|>";
const TOOL_CALL_BEGIN = "<|tool_call_begin|>";
const TOOL_CALL_ARGUMENT_BEGIN = "<|tool_call_argument_begin|>";
const TOOL_CALL_ARGUMENT_END = "<|tool_call_argument_end|>";
const TOOL_CALL_END = "<|tool_call_end|>";
const MARKERS = [TOOL_CALL_BEGIN, TOOL_CALL_ARGUMENT_BEGIN, TOOL_CALL_ARGUMENT_END, TOOL_CALL_END, TOOL_CALLS_SECTION_BEGIN, TOOL_CALLS_SECTION_END];

export interface ShimToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ShimParse {
  /** Calls that resolved to a declared tool and passed its schema check, in order. */
  readonly calls: ShimToolCall[];
  /** The reply with the tool-call markup removed. */
  readonly text: string;
  /** Calls that named a declared tool but failed its schema check. */
  readonly rejected: { readonly name: string; readonly reason: string }[];
}

/** Stage 3: turns prose into tool calls, for example a small local model with structured output. */
export type ToolInterpreter = (text: string, tools: readonly ToolSpec[]) => Promise<readonly ShimToolCall[]>;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The declared tool a model's name refers to, or undefined. */
export function resolveToolName(raw: string, tools: readonly Pick<ToolSpec, "name">[]): string | undefined {
  const trimmed = raw.trim();
  const withoutIndex = (trimmed.split(":")[0] ?? trimmed).trim();
  const withoutFunctions = (withoutIndex.startsWith("functions.") ? withoutIndex.slice("functions.".length) : withoutIndex).trim();
  const shortName = (withoutFunctions.split(".").at(-1) ?? withoutFunctions).trim();
  const withDunder = withoutFunctions.replaceAll(".", "__");
  const candidates = [...new Set([trimmed, withoutIndex, withoutFunctions, withDunder, shortName])];
  for (const candidate of candidates) if (tools.some((tool) => tool.name === candidate)) return candidate;
  for (const candidate of candidates) {
    const matches = [...new Set(tools.filter((tool) => tool.name.endsWith(`__${candidate}`)).map((tool) => tool.name))];
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

/** Double the backslash of any escape JSON doesn't know (`C:\Users` → `C:\\Users`), inside strings only. */
export function escapeInvalidBackslashes(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of input) {
    if (inString) {
      if (escaped) {
        if (!'"\\/bfnrtu'.includes(ch)) out += "\\";
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += "\\";
        escaped = true;
      } else {
        if (ch === '"') inString = false;
        out += ch;
      }
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  if (escaped) out += "\\";
  return out;
}

/** JSON, then JSON with invalid backslashes escaped, then jsonrepair. */
export function parseJsonTolerant(input: string): unknown {
  for (const attempt of [() => input, () => escapeInvalidBackslashes(input), () => jsonrepair(input)]) {
    try {
      return JSON.parse(attempt()) as Json;
    } catch {
      // Try the next, more forgiving, parse.
    }
  }
  return undefined;
}

/** The first brace-balanced object at the start of `input`, and its length. */
function firstJsonObject(input: string): { readonly json: string; readonly end: number } | undefined {
  if (!input.startsWith("{")) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const ch = input[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) return { json: input.slice(0, index + 1), end: index + 1 };
    }
  }
  return undefined;
}

/** A JSON Schema type check for one value (the subset tool schemas use). */
function hasType(value: unknown, type: unknown): boolean {
  if (Array.isArray(type)) return type.some((item) => hasType(value, item));
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Check a call's arguments against its tool's input schema: required properties, each known
 * property's `type` and `enum`, and `additionalProperties: false`. Returns why it fails, or
 * undefined. Deeper constraints are left to the tool itself.
 */
export function checkArguments(args: Readonly<Record<string, unknown>>, schema: Readonly<Record<string, unknown>>): string | undefined {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [];
  const missing = required.filter((key) => !(key in args));
  if (missing.length > 0) return `missing required ${missing.map((key) => `"${key}"`).join(", ")}`;
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key];
    if (!isObject(property)) {
      if (schema.additionalProperties === false) return `unknown argument "${key}"`;
      continue;
    }
    if ("type" in property && !hasType(value, property.type)) return `"${key}" should be ${Array.isArray(property.type) ? property.type.join(" or ") : String(property.type)}`;
    if (Array.isArray(property.enum) && !property.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) return `"${key}" should be one of ${property.enum.map((option) => JSON.stringify(option)).join(", ")}`;
  }
  return undefined;
}

class Collector {
  readonly calls: ShimToolCall[] = [];
  readonly rejected: { name: string; reason: string }[] = [];
  readonly #tools: readonly ToolSpec[];

  constructor(tools: readonly ToolSpec[]) {
    this.#tools = tools;
  }

  /** Add a call if it resolves and passes its schema; true when it named a declared tool. */
  add(rawName: string, args: unknown): boolean {
    const name = resolveToolName(rawName, this.#tools);
    if (!name || name === "noop") return false;
    if (!isObject(args)) {
      this.rejected.push({ name, reason: "arguments aren't a JSON object" });
      return true;
    }
    const tool = this.#tools.find((candidate) => candidate.name === name);
    const problem = tool ? checkArguments(args, tool.inputSchema) : undefined;
    if (problem) this.rejected.push({ name, reason: problem });
    else this.calls.push({ name, args });
    return true;
  }
}

/** Stage 1: Kimi/Moonshot's `<|tool_call_begin|> name <|tool_call_argument_begin|> {json} <|tool_call_end|>`. */
function parseTokenized(content: string, collector: Collector): void {
  let rest = content;
  for (let begin = rest.indexOf(TOOL_CALL_BEGIN); begin >= 0; begin = rest.indexOf(TOOL_CALL_BEGIN)) {
    const after = rest.slice(begin + TOOL_CALL_BEGIN.length);
    const end = after.indexOf(TOOL_CALL_END);
    if (end < 0) break;
    const body = after.slice(0, end);
    const marker = body.indexOf(TOOL_CALL_ARGUMENT_BEGIN);
    const brace = body.indexOf("{");
    rest = after.slice(end + TOOL_CALL_END.length);
    // `name <|tool_call_argument_begin|> {json}`, or just `name {json}`.
    const [rawName, rawArgs] = marker >= 0 ? [body.slice(0, marker), body.slice(marker + TOOL_CALL_ARGUMENT_BEGIN.length)] : brace >= 0 ? [body.slice(0, brace), body.slice(brace)] : [undefined, undefined];
    if (rawName === undefined || rawArgs === undefined) continue;
    collector.add(rawName, parseJsonTolerant(rawArgs.replace(TOOL_CALL_ARGUMENT_END, "").trim()));
  }
}

/** Stage 2: brace-balanced `{"name": …, "arguments": {…}}` objects anywhere in the text. Returns the spans used. */
function parseInlineJson(content: string, collector: Collector): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let offset = 0;
  for (let start = content.indexOf("{", offset); start >= 0; start = content.indexOf("{", offset)) {
    const object = firstJsonObject(content.slice(start));
    if (!object) break;
    const value = parseJsonTolerant(object.json);
    if (isObject(value) && typeof value.name === "string" && isObject(value.arguments) && collector.add(value.name, value.arguments)) spans.push({ start, end: start + object.end });
    offset = start + object.end;
  }
  return spans;
}

/** Remove Kimi's tool-call sections and any stray markers. */
function stripTokenizedMarkup(content: string): string {
  let stripped = content;
  for (let start = stripped.indexOf(TOOL_CALLS_SECTION_BEGIN); start >= 0; start = stripped.indexOf(TOOL_CALLS_SECTION_BEGIN)) {
    const end = stripped.indexOf(TOOL_CALLS_SECTION_END, start + TOOL_CALLS_SECTION_BEGIN.length);
    stripped = end < 0 ? stripped.slice(0, start) : stripped.slice(0, start) + stripped.slice(end + TOOL_CALLS_SECTION_END.length);
  }
  for (const marker of MARKERS) stripped = stripped.replaceAll(marker, " ");
  return stripped.trim();
}

/** Remove the JSON directives that became calls, and the "Using tool: x" lines in front of them. */
function removeSpans(content: string, spans: readonly { start: number; end: number }[]): string {
  let out = content;
  for (const span of [...spans].reverse()) {
    const before = out.slice(0, span.start).replace(/(^|\n)[ \t]*using tool:[^\n]*\n?[ \t]*$/i, "$1");
    out = before + out.slice(span.end);
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Stages 1 and 2. */
export function parseShimToolCalls(content: string, tools: readonly ToolSpec[]): ShimParse {
  const tokenized = new Collector(tools);
  parseTokenized(content, tokenized);
  if (tokenized.calls.length > 0 || tokenized.rejected.length > 0 || content.includes(TOOL_CALL_BEGIN)) {
    return { calls: tokenized.calls, rejected: tokenized.rejected, text: stripTokenizedMarkup(content) };
  }
  const inline = new Collector(tools);
  const spans = parseInlineJson(content, inline);
  return { calls: inline.calls, rejected: inline.rejected, text: removeSpans(content, spans) };
}

/** All three stages: the interpreter runs only when the text had no tool call the parsers could find. */
export async function interpretToolCalls(content: string, tools: readonly ToolSpec[], interpreter?: ToolInterpreter): Promise<ShimParse> {
  const parsed = parseShimToolCalls(content, tools);
  if (parsed.calls.length > 0 || parsed.rejected.length > 0 || !interpreter || tools.length === 0 || content.trim() === "") return parsed;
  const collector = new Collector(tools);
  for (const call of await interpreter(content, tools)) collector.add(call.name, call.args);
  return { calls: collector.calls, rejected: collector.rejected, text: parsed.text };
}

/** Each tool's name, schema (compact JSON), and description, for the system prompt. */
export function formatToolInfo(tools: readonly ToolSpec[]): string {
  return tools.map((tool) => `Tool Name: ${tool.name}\nSchema: ${JSON.stringify(tool.inputSchema)}\nDescription: ${JSON.stringify(tool.description)}\n\n`).join("");
}

/** The system prompt for a model without native tool calls: the tools, and how to call one as JSON. */
export function shimSystemPrompt(system: string, tools: readonly ToolSpec[]): string {
  return `${system}\n\n${formatToolInfo(tools)}\n\nBreak down your task into smaller steps and do one step and tool call at a time. Do not try to use multiple tools at once. If you want to use a tool, tell the user what tool to use by specifying the tool in this JSON format\n{\n  "name": "tool_name",\n  "arguments": {\n    "parameter1": "value1",\n    "parameter2": "value2"\n }\n}. After you get the tool result back, consider the result and then proceed to do the next step and tool call if required.`;
}

/**
 * Past tool calls and results as plain text, because APIs reject tool blocks when a request
 * declares no tools (and in shim mode it declares none).
 */
export function shimHistory(history: readonly HistoryMessage[]): HistoryMessage[] {
  return history.map((message) => {
    if (!message.content.some((part) => part.type !== "text")) return message;
    const content = message.content.map((part): ContentPart => {
      switch (part.type) {
        case "text":
        case "reasoning":
        case "reference":
        case "image":
          // Not tool blocks: toPrompt handles them the same with or without the shim.
          return part;
        case "tool-call":
          return { type: "text", text: `Using tool: ${part.name}\n{\n  "name": ${JSON.stringify(part.name)},\n  "arguments": ${JSON.stringify(part.args ?? {}, null, 2)}\n}` };
        case "tool-result":
          return { type: "text", text: part.isError ? `Tool error: ${part.output}` : `Tool result:\n${part.output}` };
        default: {
          const _exhaustive: never = part;
          return _exhaustive;
        }
      }
    });
    return { ...message, content };
  });
}
