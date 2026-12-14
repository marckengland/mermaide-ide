import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { expect, it } from "vitest";
import { SessionId } from "@mermaide/protocol";
import { BUILTIN_AGENTS, checkPromptLibrary, defaultPromptLibrary, PromptBuilder, PromptLibrary, type AgentDefinition } from "../src/index.ts";

const sessionId = SessionId.parse(`ses_${"0".repeat(26)}`);
const build = (agent: AgentDefinition, prompt = "Explain this.") => new PromptBuilder({ language: { displayLanguage: "en" } }).build({ sessionId, turnId: null, agent, prompt, files: [], folders: [], tools: new Set() });

it("includes the shared response defaults for inline, library and custom native agents without replacing their identity", () => {
  const guidance = defaultPromptLibrary().module("base/communication").text;
  const agents: AgentDefinition[] = [BUILTIN_AGENTS.find(agent => agent.name === "build")!, BUILTIN_AGENTS.find(agent => agent.name === "plan")!, { name: "custom", description: "A JSON-only helper", system: "Return exactly the requested JSON schema.", tools: "read-only" }];
  for (const agent of agents) {
    const assembled = build(agent);
    expect(assembled.system.startsWith(agent.system)).toBe(true);
    expect(assembled.sections.find(section => section.id === "rules")).toMatchObject({ stable: true, slot: "rules", text: expect.stringContaining(guidance) });
    expect(assembled.system).toContain("Reply in English (en)");
    expect(assembled.system).toContain("Follow the user's requested format");
    expect(assembled.system).toContain("Never invent measurements");
  }
});

it("keeps the communication defaults in the stable prefix when the user's question changes", () => {
  const agent = BUILTIN_AGENTS.find(agent => agent.name === "build")!;
  const first = build(agent, "Answer yes or no."), second = build(agent, "Compare these tools with a table.");
  expect(first.sections.find(section => section.id === "rules")).toEqual(second.sections.find(section => section.id === "rules"));
  expect(first.turn).toBe("");
  expect(first.system).toContain("Use prose for a simple fact");
});

it("rejects missing, agent-owned and template-colliding shared rules", () => {
  for (const rule of ["base/missing", "workflows/plan", "editor/explain"]) {
    const dir = mkdtempSync(path.join(tmpdir(), "mermaide-reply-library-"));
    try {
      cpSync(defaultPromptLibrary().dir, dir, { recursive: true });
      const manifest = path.join(dir, "manifest.yaml");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace("rules: [base/communication]", `rules: [base/communication, ${rule}]`));
      const errors = checkPromptLibrary(dir);
      expect(errors.some(error => error.includes(rule) && (error.includes("isn't a module") || error.includes("must belong") || error.includes("also part of a system prompt")))).toBe(true);
      expect(() => PromptLibrary.load([dir])).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

it("keeps older embedding libraries without shared rules usable", () => {
 const dir = mkdtempSync(path.join(tmpdir(), "mermaide-legacy-prompts-"));
 try {
  cpSync(defaultPromptLibrary().dir, dir, { recursive: true });
  const file = path.join(dir, "manifest.yaml"), manifest = parse(readFileSync(file, "utf8"));
  delete manifest.rules; manifest.modules = manifest.modules.filter((entry: { id: string }) => entry.id !== "base/communication");
  rmSync(path.join(dir, "base/communication.md")); writeFileSync(file, stringify(manifest));
  const library = PromptLibrary.load([dir]); expect(library.rules()).toBe("");
  const agent = BUILTIN_AGENTS.find(item => item.name === "build")!;
  const assembled = new PromptBuilder({ library }).build({ sessionId, turnId: null, agent, prompt: "Return JSON.", files: [], folders: [], tools: new Set() });
  expect(assembled.system.startsWith(agent.system)).toBe(true); expect(assembled.problems).toEqual([]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});
