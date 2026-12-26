import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as config from "../src/index.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
async function fixture(files: Record<string, string>) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "custom-commands-"))); roots.push(root);
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), userConfigDir = path.join(home, ".mermaide");
  mkdirSync(workspace, { recursive: true }); mkdirSync(userConfigDir, { recursive: true });
  for (const [relative, text] of Object.entries(files)) { const file = path.join(root, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); }
  const safety = new config.SafetyGate({ workspace, home, userConfigDir, dataDir: path.join(root, "private") });
  const service = new config.ConfigService({ workspace, home, userConfigDir, safety, connectors: config.builtInConnectors() });
  await service.compile(); await safety.approveTrust(safety.trustReviewHash());
  const compiled = await service.compile();
  return { root, workspace, safety, service, compiled };
}

it("refuses an overlong command without hiding healthy catalog entries", async () => {
  const h = await fixture({ [`workspace/.mermaide/commands/${"a".repeat(201)}.md`]: "---\ndescription: Too long\n---\nPrompt", "workspace/.mermaide/commands/explain.md": "---\ndescription: Healthy\n---\nExplain" });
  const result = config.compileCustomCommands({ items: h.compiled.effective, safety: h.safety });
  expect(result.commands.map(command => command.name)).toEqual(["explain"]);
  expect(result.problems).toHaveLength(1); expect(result.problems[0]?.message).toMatch(/name|200|limit/i);
});

it("compiles the reviewed workspace winner and preserves command defaults and provenance", async () => {
  expect(config).toHaveProperty("compileCustomCommands");
  const h = await fixture({ "workspace/.mermaide/commands/explain.md": "---\ndescription: Explain selected work\nagent: plan\nrole: review\nmodel: fake/local\n---\nExplain $ARGUMENTS twice: $ARGUMENTS", "home/.mermaide/commands/explain.md": "---\ndescription: User copy\n---\nWrong template" });
  const result = config.compileCustomCommands({ items: h.compiled.effective, safety: h.safety, reservedNames: ["new"] });
  expect(result.problems).toEqual([]);
  expect(result.commands).toHaveLength(1);
  expect(result.commands[0]).toMatchObject({ name: "explain", description: "Explain selected work", template: "Explain $ARGUMENTS twice: $ARGUMENTS", agent: "plan", role: "review", model: "fake/local", source: { scope: "workspace", source: { connector: "mermaide", path: path.join(h.workspace, ".mermaide/commands/explain.md") } } });
});

it("refuses changed bytes, empty bodies and reserved built-in names", async () => {
  expect(config).toHaveProperty("compileCustomCommands");
  const h = await fixture({ "workspace/.mermaide/commands/new.md": "---\ndescription: Shadow built-in\n---\nWrong", "workspace/.mermaide/commands/empty.md": "---\ndescription: Empty\n---\n", "workspace/.mermaide/commands/explain.md": "---\ndescription: Explain\n---\nOriginal" });
  writeFileSync(path.join(h.workspace, ".mermaide/commands/explain.md"), "---\ndescription: Explain\n---\nUnreviewed");
  const result = config.compileCustomCommands({ items: h.compiled.effective, safety: h.safety, reservedNames: ["new"] });
  expect(result.commands).toEqual([]); expect(result.problems).toHaveLength(3);
  expect(result.problems.map(p => p.message).join("\n")).toMatch(/review/i);
});

it.each(["claude", "opencode"])("loads compatible reviewed %s Markdown without dropping execution metadata", async connector => {
  expect(config).toHaveProperty("compileCustomCommands");
  const h = await fixture({ [`workspace/.${connector}/commands/explain.md`]: "---\ndescription: Connector explanation\nagent: plan\nrole: review\nmodel: fake/local\n---\nExplain $ARGUMENTS" });
  await h.service.setMode(connector, "read"); await h.service.compile(); await h.safety.approveTrust(h.safety.trustReviewHash());
  const compiled = await h.service.compile(), result = config.compileCustomCommands({ items: compiled.effective, safety: h.safety });
  expect(result.problems).toEqual([]); expect(result.commands).toHaveLength(1);
  expect(result.commands[0]).toMatchObject({ agent: "plan", role: "review", model: "fake/local", template: "Explain $ARGUMENTS", source: { source: { connector } } });
  expect(compiled.unmapped.filter(p => /agent|role|model/.test(p.reason))).toEqual([]);
});

it("rejects unsupported connector restrictions rather than treating them as an unrestricted template", async () => {
  expect(config).toHaveProperty("compileCustomCommands");
  const h = await fixture({ "workspace/.claude/commands/explain.md": "---\ndescription: Restricted\nallowed-tools: Read\n---\nExplain $ARGUMENTS" });
  await h.service.setMode("claude", "read"); await h.service.compile(); await h.safety.approveTrust(h.safety.trustReviewHash());
  const compiled = await h.service.compile(), result = config.compileCustomCommands({ items: compiled.effective, safety: h.safety });
  expect(result.commands).toEqual([]); expect(result.problems).not.toEqual([]);
});

it("substitutes arguments literally and bounds expansion before allocating it", () => {
  expect(config).toHaveProperty("expandCommandTemplate");
  expect(config.expandCommandTemplate("A $ARGUMENTS B $ARGUMENTS", "$& $` $' $ARGUMENTS")).toBe("A $& $` $' $ARGUMENTS B $& $` $' $ARGUMENTS");
  expect(config.expandCommandTemplate("Fixed prompt", "unused")).toBe("Fixed prompt");
  expect(() => config.expandCommandTemplate("$ARGUMENTS".repeat(100_000), "x".repeat(100_000))).toThrow(/limit|large/i);
});
