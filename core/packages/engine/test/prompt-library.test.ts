// Task 5.2: the prompt library (R18.1, R18.2, R18.4). The repo's `prompts/` folder is checked
// against its manifest (every module has a complete header and an entry, and they agree), the
// manifest against its JSON Schema, families are matched from catalog facts, a family's variant
// replaces the base module and anything else falls back to it, and the prompt builder picks the
// variant per model call without breaking the cache-stable order.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_AGENTS, checkPromptLibrary, defaultPromptLibrary, parsePromptModule, PromptBuilder, PromptLibrary, readPromptManifest, SAFETY_PROMPT, type AgentDefinition } from "../src/index.ts";

const PROMPTS = path.resolve(import.meta.dirname, "..", "..", "..", "..", "prompts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the repo's library to break. */
function copy(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mermaide-prompts-"));
  dirs.push(dir);
  cpSync(PROMPTS, dir, { recursive: true });
  return dir;
}
/** Copy a file, creating the target's folders. */
const cpFile = (from: string, to: string) => {
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to);
};
const edit = (dir: string, file: string, change: (text: string) => string) => writeFileSync(path.join(dir, file), change(readFileSync(path.join(dir, file), "utf8")));

const agent = (name: string): AgentDefinition => {
  const found = BUILTIN_AGENTS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no ${name} agent`);
  return found;
};
const sessionId = SessionId.parse("ses_01j00000000000000000000000");
const buildFor = (builder: PromptBuilder, definition: AgentDefinition, model: string | null) =>
  builder.build({ sessionId, turnId: null, agent: definition, model, prompt: "", files: [], folders: [], tools: new Set() });

describe("the repo's prompt library", () => {
  it("has a manifest that matches its schema, and every module file agrees with its entry", () => {
    const read = readPromptManifest(PROMPTS);
    expect(read.ok).toBe(true);
    expect(checkPromptLibrary(PROMPTS)).toEqual([]);
  });

  it("gives every module an Apache-2.0 or MIT license and a source (R18.4)", () => {
    const library = defaultPromptLibrary();
    for (const entry of library.manifest.modules) {
      expect(["Apache-2.0", "MIT"]).toContain(entry.license);
      expect(entry.source.length).toBeGreaterThan(10);
      for (const variant of [null, ...(entry.variants ?? [])]) expect(library.module(entry.id, variant)).toMatchObject({ license: entry.license, source: entry.source, version: String(entry.version) });
    }
  });

  it("builds the built-in library agents from their manifest modules, safety last", () => {
    const library = defaultPromptLibrary();
    expect(SAFETY_PROMPT).toBe(library.module("base/safety").text);
    for (const definition of BUILTIN_AGENTS) {
      expect(definition.system).toContain(SAFETY_PROMPT);
      if (definition.library === undefined) continue;
      const prompt = library.agent(definition.library);
      expect(definition.system).toBe(prompt.text);
      expect(prompt.modules.at(-1)?.id).toBe("base/safety");
      expect(definition.system).not.toContain("<!--");
    }
    expect(agent("plan").system).toContain("You are Mermaide in plan mode.");
  });
});

describe("parsePromptModule", () => {
  it("reads a CRLF module (a Windows checkout or editor) like an LF one", () => {
    const lf = "<!--\nmodule: workflows/crlf\nversion: 2\nagent: plan\nsource: us\nlicense: Apache-2.0\n-->\nFirst line.\n\nSecond line.\n";
    const parsed = parsePromptModule("workflows/crlf", lf.replace(/\n/g, "\r\n"));
    expect(parsed).toEqual(parsePromptModule("workflows/crlf", lf));
    expect(parsed).toMatchObject({ version: "2", agent: "plan", source: "us", license: "Apache-2.0", variant: null, text: "First line.\n\nSecond line." });
  });
});
describe("checkPromptLibrary", () => {
  it("finds a module file that isn't in the manifest, and an entry without its file", () => {
    const dir = copy();
    writeFileSync(path.join(dir, "workflows", "stray.md"), "<!--\nmodule: workflows/stray\nversion: 1\nagent: plan\nsource: us\nlicense: Apache-2.0\n-->\nText.\n");
    rmSync(path.join(dir, "workflows", "plan.md"));
    expect(checkPromptLibrary(dir)).toEqual(expect.arrayContaining(["workflows/stray.md: not in manifest.yaml", "workflows/plan.md: listed in manifest.yaml (workflows/plan) but missing"]));
  });

  it("finds a header that disagrees with the manifest, or is incomplete", () => {
    const dir = copy();
    edit(dir, "workflows/plan.md", (text) => text.replace("version: 1", "version: 2"));
    edit(dir, "base/safety.md", (text) => text.replace("license: Apache-2.0\n", ""));
    expect(checkPromptLibrary(dir)).toEqual(expect.arrayContaining(["workflows/plan.md: header version is 2, manifest.yaml says 1", "base/safety.md: Prompt module base/safety's header has no license"]));
  });

  it("refuses a manifest that doesn't match its schema, and a disallowed license", () => {
    const dir = copy();
    edit(dir, "manifest.yaml", (text) => text.replace("  - id: workflows/plan\n    version: 1\n    agent: plan\n    source: Mermaide, written for this project (no upstream text)\n    license: Apache-2.0", "  - id: workflows/plan\n    version: 1\n    agent: plan\n    source: Mermaide, written for this project (no upstream text)\n    license: GPL-3.0"));
    expect(checkPromptLibrary(dir).join("\n")).toMatch(/manifest\.yaml: \/modules\/\d+\/license must be equal to one of the allowed values/);
    expect(() => PromptLibrary.load([dir])).toThrow(/has problems/);
  });

  it("checks variants: a declared variant needs its file with a matching header, and every variant file needs its declaration", () => {
    const dir = copy();
    edit(dir, "manifest.yaml", (text) => text.replace("    agent: plan\n", "    agent: plan\n    variants: [gemini]\n"));
    expect(checkPromptLibrary(dir)).toContain("variants/gemini/workflows/plan.md: listed in manifest.yaml (workflows/plan's gemini variant) but missing");
    cpFile(path.join(dir, "workflows", "plan.md"), path.join(dir, "variants", "gemini", "workflows", "plan.md"));
    expect(checkPromptLibrary(dir)).toContain("variants/gemini/workflows/plan.md: Prompt module workflows/plan's gemini variant says variant: (none)");
    edit(dir, "variants/gemini/workflows/plan.md", (text) => text.replace("agent: plan\n", "agent: plan\nvariant: gemini\n"));
    expect(checkPromptLibrary(dir)).toEqual([]);
    cpFile(path.join(dir, "variants", "gemini", "workflows", "plan.md"), path.join(dir, "variants", "qwen", "workflows", "plan.md"));
    expect(checkPromptLibrary(dir)).toContain("variants/qwen/workflows/plan.md: not in manifest.yaml");
  });

  it("checks the agents: modules they use exist and belong to them, and no module goes unused", () => {
    const dir = copy();
    edit(dir, "manifest.yaml", (text) => text.replace("  plan: [workflows/plan, base/safety]", "  plan: [workflows/project-setup, base/missing]"));
    expect(checkPromptLibrary(dir)).toEqual(expect.arrayContaining(["manifest.yaml: agent plan uses workflows/project-setup, which belongs to project-setup", "manifest.yaml: agent plan uses base/missing, which isn't a module", "manifest.yaml: no agent or template uses module workflows/plan"]));
  });

  it("checks the templates (R35): each is a shared module that no system prompt uses", () => {
    const dir = copy();
    edit(dir, "manifest.yaml", (text) => text.replace("templates:\n", "templates:\n  - base/safety\n  - workflows/plan\n  - editor/missing\n"));
    expect(checkPromptLibrary(dir)).toEqual(expect.arrayContaining(["manifest.yaml: template base/safety is also part of a system prompt (plan, project-setup, spec-requirements, spec-design, spec-tasks, spec-task-exec, bugfix, quick-spec)", "manifest.yaml: template workflows/plan belongs to plan; a template belongs to *", "manifest.yaml: template editor/missing isn't a module"]));
  });
});

describe("user-prompt templates (R35.2, R35.3)", () => {
  it("lists the editor's quick actions and the fix prompt, with their placeholders", () => {
    const templates = defaultPromptLibrary().templates();
    expect(templates.map((template) => template.id)).toEqual(["editor/explain", "editor/fix", "editor/comment", "editor/optimize", "editor/tests", "editor/fix-diagnostic"]);
    for (const template of templates) expect(template.text).toContain("{{location}}");
    expect(templates.find((template) => template.id === "editor/fix-diagnostic")?.text).toContain("{{diagnostic}}");
  });
});

describe("families and variants (R18.2)", () => {
  const library = defaultPromptLibrary();
  it("matches a family by model pattern at any provider, by provider or SDK, or by running locally", () => {
    expect(library.family({ id: "anthropic/claude-sonnet-5", sdk: "anthropic" })).toBe("anthropic");
    expect(library.family({ id: "amazon-bedrock/anthropic.claude-sonnet-5-v1:0", sdk: "amazon-bedrock" })).toBe("anthropic");
    expect(library.family({ id: "openrouter/anthropic/claude-fable-5.1", sdk: "openrouter" })).toBe("anthropic");
    expect(library.family({ id: "openai/gpt-5.6-sol", sdk: "openai" })).toBe("openai");
    expect(library.family({ id: "azure/my-deployment", sdk: "azure" })).toBe("openai");
    expect(library.family({ id: "google/gemini-3.1-pro", sdk: "google" })).toBe("gemini");
    expect(library.family({ id: "moonshot/kimi-k3" })).toBe("kimi");
    expect(library.family({ id: "zai/glm-5.3" })).toBe("glm");
    expect(library.family({ id: "alibaba/qwen3.8-max" })).toBe("qwen");
    expect(library.family({ id: "deepseek/deepseek-v4-pro", sdk: "deepseek" })).toBe("deepseek");
    // A local model is `local` first, whatever it's called.
    expect(library.family({ id: "ollama/qwen3:8b", sdk: "ollama", local: true })).toBe("local");
    // No family: the base modules.
    expect(library.family({ id: "mistral/mistral-large-3", sdk: "mistral" })).toBeUndefined();
    expect(library.family({ id: "amazon-bedrock/amazon.nova-2-lite-v1:0", sdk: "amazon-bedrock" })).toBeUndefined();
  });

  it("uses a family's variant where it has one and the base module everywhere else", () => {
    const dir = copy();
    edit(dir, "manifest.yaml", (text) => text.replace("    agent: plan\n", "    agent: plan\n    variants: [anthropic]\n"));
    cpFile(path.join(dir, "workflows", "plan.md"), path.join(dir, "variants", "anthropic", "workflows", "plan.md"));
    edit(dir, "variants/anthropic/workflows/plan.md", (text) => text.replace("agent: plan\n", "agent: plan\nvariant: anthropic\n").replace("You are Mermaide in plan mode.", "<role>You are Mermaide in plan mode.</role>"));
    const loaded = PromptLibrary.load([dir]);
    const claude = loaded.agent("plan", "anthropic");
    expect(claude.text).toContain("<role>You are Mermaide in plan mode.</role>");
    expect(claude.modules).toEqual([
      { id: "workflows/plan", variant: "anthropic", version: "1" },
      { id: "base/safety", variant: null, version: "1" },
    ]);
    expect(claude.files).toEqual(["variants/anthropic/workflows/plan.md", "base/safety.md"]);
    // Another family, and no family, get the base module.
    expect(loaded.agent("plan", "openai").text).toBe(loaded.agent("plan").text);
    expect(loaded.agent("plan").text).not.toContain("<role>");

    // The builder picks the variant per model call; the section stays first and cached.
    const families: (string | null)[] = [];
    const builder = new PromptBuilder({ library: loaded, family: (model) => (families.push(model), model?.startsWith("anthropic/") ? "anthropic" : undefined) });
    const onClaude = buildFor(builder, agent("plan"), "anthropic/claude-sonnet-5");
    expect(onClaude.sections[0]).toMatchObject({ id: "agent:plan", slot: "agent", stable: true, label: "Agent: plan (anthropic variant)", source: "prompts/variants/anthropic/workflows/plan.md, prompts/base/safety.md" });
    expect(onClaude.system.startsWith(claude.text)).toBe(true);
    expect(buildFor(builder, agent("plan"), "anthropic/claude-sonnet-5").system).toBe(onClaude.system);
    const onGpt = buildFor(builder, agent("plan"), "openai/gpt-5.6-sol");
    expect(onGpt.sections[0]).toMatchObject({ label: "Agent: plan", source: "prompts/workflows/plan.md, prompts/base/safety.md" });
    expect(onGpt.system.startsWith(loaded.agent("plan").text)).toBe(true);
    expect(buildFor(builder, agent("plan"), null).system).toBe(onGpt.system);
    expect(families).toEqual(["anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5", "openai/gpt-5.6-sol", null]);
    // Agents outside the library keep their fixed prompt, and the family isn't asked.
    expect(buildFor(builder, agent("build"), "anthropic/claude-sonnet-5").sections[0]).toMatchObject({ text: agent("build").system, label: "Agent: build" });
    expect(families).toHaveLength(4);
  });

  it("falls back to the agent's fixed text with a problem when the library can't build it", () => {
    const builder = new PromptBuilder({ family: () => "anthropic" });
    const built = buildFor(builder, { ...agent("plan"), library: "nobody" }, "anthropic/claude-sonnet-5");
    expect(built.sections[0]?.text).toBe(agent("plan").system);
    expect(built.problems).toEqual([expect.stringContaining("The prompt library has no agent nobody")]);
  });
});
