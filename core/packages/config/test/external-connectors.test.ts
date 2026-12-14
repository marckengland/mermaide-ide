import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ConfigItem } from "../src/model.ts";

const roots: string[] = [];
const description = "Use these instructions for a focused repository task while respecting the selected files and the user's explicit constraints.";
function workspace() { const root = realpathSync(mkdtempSync(join(tmpdir(), "external-connectors-"))); roots.push(root); return root; }
function write(root: string, file: string, content: string | object) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content)); }
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
async function connector(id: string) { const api = await import("../src/external-connectors.ts"); return api.remainingConnectors().find((entry) => entry.id === id)!; }

describe("remaining connector reads", () => {
  it("loads every declared connector from native files with source provenance", async () => {
    const root = workspace();
    write(root, "CLAUDE.md", "Claude instructions\n");
    write(root, ".claude/agents/reviewer.md", `---\nname: reviewer\ndescription: ${description}\ntools: Read, Grep\n---\nReview files.\n`);
    write(root, ".claude/skills/manual/SKILL.md", `---\nname: manual\ndescription: ${description}\ndisable-model-invocation: true\n---\nManual instructions.\n`);
    write(root, ".cursor/rules/typed.mdc", "---\nglobs: src/**/*.ts\nalwaysApply: false\n---\nTypeScript rules.\n");
    write(root, ".codex/config.toml", '[mcp_servers.echo]\ncommand = "node"\nargs = ["server.js"]\n[mcp_servers.echo.env]\nMODE = "safe"\n');
    write(root, "GEMINI.md", "Gemini instructions\n"); write(root, ".gemini/settings.json", { mcpServers: { remote: { httpUrl: "https://example.invalid/mcp" } } });
    write(root, "opencode.json", { mcp: { local: { type: "local", command: ["node", "server.js"], environment: { MODE: "safe" }, enabled: false } } });
    write(root, ".specify/memory/constitution.md", "Constitution\n"); write(root, ".specify/specs/demo/spec.md", "Spec\n");
    write(root, ".windsurf/rules/typed.md", "---\ntrigger: glob\nglobs: src/**/*.ts\n---\nTypeScript rules.\n");
    write(root, ".clinerules/work.md", "Cline rules\n");
    write(root, ".github/instructions/typed.instructions.md", '---\napplyTo: "src/**/*.ts"\n---\nTypeScript rules.\n');
    write(root, ".agents/skills/shared/SKILL.md", `---\nname: shared\ndescription: ${description}\npaths: [src/**]\n---\nShared instructions.\n`);
    for (const id of ["claude", "cursor", "codex", "gemini", "opencode", "spec-kit", "windsurf", "cline", "copilot", "agents-skills"]) {
      const source = await connector(id); expect(await source.detect(root)).toBe(true);
      const result = await source.load(root, "workspace");
      expect(result.items.length, id).toBeGreaterThan(0);
      expect(result.items.every((item) => item.source.connector === id && item.source.path.startsWith(root))).toBe(true);
    }
    expect((await (await connector("claude")).load(root, "workspace")).items.find((item) => item.kind === "skill")?.data).toMatchObject({ inclusion: "manual" });
    expect((await (await connector("gemini")).load(root, "workspace")).items.find((item) => item.kind === "mcp")?.data).toMatchObject({ url: "https://example.invalid/mcp", transport: "http" });
    expect((await (await connector("opencode")).load(root, "workspace")).items.find((item) => item.kind === "mcp")?.data).toMatchObject({ command: "node", args: ["server.js"], disabled: true });
  });

  it("lists unsupported settings, blocked symlinks and credential sources without importing them", async () => {
    const root = workspace(); const outside = workspace();
    write(root, ".claude/settings.json", { hooks: { UnsupportedEvent: [{ hooks: [{ type: "command", command: "echo unsafe" }] }] } });
    write(root, ".codex/auth.json", { access_token: "DO_NOT_IMPORT_CREDENTIALS" });
    write(outside, "SKILL.md", `---\nname: stolen\ndescription: ${description}\n---\nOutside content\n`);
    mkdirSync(join(root, ".agents/skills"), { recursive: true }); symlinkSync(outside, join(root, ".agents/skills/stolen"));
    const claude = await (await connector("claude")).load(root, "workspace"); expect(claude.unmapped.length).toBeGreaterThan(0);
    const codex = await (await connector("codex")).load(root, "workspace"); expect(JSON.stringify(codex)).not.toContain("DO_NOT_IMPORT_CREDENTIALS");
    const shared = await (await connector("agents-skills")).load(root, "workspace"); expect(shared.items).toEqual([]); expect(shared.unmapped.length).toBeGreaterThan(0);
  });

  it("keeps malformed or privilege-filtered MCP definitions disabled rather than dropping restrictions", async () => {
    const root = workspace();
    write(root, ".codex/config.toml", '[mcp_servers.broken]\ncommand = "node"\nargs = [unparsed_value]\n');
    const result = await (await connector("codex")).load(root, "workspace");
    expect(result.items.find((item) => item.kind === "mcp")?.data).toMatchObject({ disabled: true });
    expect(result.unmapped.length).toBeGreaterThan(0);
    write(root, ".cursor/mcp.json", { mcpServers: { filtered: { command: "node", enabled_tools: ["safe"] } } });
    expect((await (await connector("cursor")).load(root, "workspace")).items[0]?.data).toMatchObject({ disabled: true });
  });

  it("reads OpenCode JSONC without treating URL comment markers as comments", async () => {
    const root = workspace(); write(root, "opencode.jsonc", '{\n// host comment\n"mcp": {"remote": {"type":"remote", "url":"https://example.invalid/a//b",},},\n}');
    expect((await (await connector("opencode")).load(root, "workspace")).items.find((item) => item.kind === "mcp")?.data).toMatchObject({ url: "https://example.invalid/a//b" });
  });

  it("provides the correct inline OpenCode agent body without importing another agent's prompt", async () => {
    const { readConnectorItemBody } = await import("../src/external-connectors.ts");
    const root = workspace(); write(root, "opencode.json", { agent: { first: { description: "First", prompt: "First agent prompt" }, second: { description: "Second", prompt: "Second agent prompt" } } });
    const loaded = await (await connector("opencode")).load(root, "workspace");
    const second = loaded.items.find((item) => item.id === "agent:second")!;
    expect(readConnectorItemBody(second, root)).toBe("Second agent prompt");
  });

  it("normalizes source-host boolean spellings without dropping a manual-only skill during schema validation", async () => {
    const { acceptConnectorLoad } = await import("../src/connectors.ts");
    const root = workspace(); write(root, ".claude/skills/manual/SKILL.md", `---\nname: manual\ndescription: ${description}\ndisable-model-invocation: "TRUE"\n---\nManual instructions.\n`);
    const load = await (await connector("claude")).load(root, "workspace");
    const accepted = acceptConnectorLoad({ connector: "claude", scope: "workspace", load });
    expect(accepted.items.find((item) => item.kind === "skill")?.data).toMatchObject({ inclusion: "manual", "disable-model-invocation": true });
  });

  it("refuses a partial connector result when its bounded directory scan is incomplete", async () => {
    const root = workspace(); write(root, ".cursor/rules/early.mdc", "---\nalwaysApply: true\n---\nEarly body.\n");
    write(root, `.cursor/rules/${Array.from({ length: 14 }, () => "deep").join("/")}/deep.mdc`, "---\nalwaysApply: true\n---\nDeep body.\n");
    const result = await (await connector("cursor")).load(root, "workspace");
    expect(result.items).toEqual([]); expect(result.unmapped.some((entry) => /resource limit/i.test(entry.reason))).toBe(true);
  });

  it("does not flatten nested plugin or host-managed sync collections into native skill activation", async () => {
    const root = workspace();
    for (const [file, name] of [[".claude/skills/native/SKILL.md", "native"], [".claude/skills/bundle/skills/nested/SKILL.md", "nested"], [".claude/skills/synced/provider/remote/SKILL.md", "remote"]]) write(root, file!, `---\nname: ${name}\ndescription: ${description}\n---\nSkill instructions.\n`);
    const result = await (await connector("claude")).load(root, "workspace");
    expect(result.items.filter((item) => item.kind === "skill").map((item) => item.id)).toEqual(["skill:native"]);
    expect(result.unmapped.filter((entry) => /nested|host-managed/i.test(entry.reason))).toHaveLength(2);
  });
});

describe("connector export plans", () => {
  it("preserves unrelated existing MCP servers and settings while preparing an export", async () => {
    const root = workspace();
    write(root, ".gemini/settings.json", { theme: "dark", mcpServers: { existing: { command: "old" } } });
    const item: ConfigItem = { kind: "mcp", id: "mcp:new", scope: "workspace", source: { connector: "mermaide", path: join(root, ".mermaide/settings/mcp.json") }, data: { command: "node" } };
    const plan = await (await connector("gemini")).exportItems!([item], root);
    expect(JSON.parse(plan.files[0]!.content)).toMatchObject({ theme: "dark", mcpServers: { existing: { command: "old" }, new: { command: "node" } } });
  });

  it("preserves unrelated Codex tables while replacing only reviewed MCP entries", async () => {
    const root = workspace(); write(root, ".codex/config.toml", 'model = "selected-model"\n[mcp_servers.existing]\ncommand = "old"\n[mcp_servers.new]\ncommand = "before"\n[notice]\ntext = "untouched"\n');
    const item: ConfigItem = { kind: "mcp", id: "mcp:new", scope: "workspace", source: { connector: "mermaide", path: join(root, ".mermaide/settings/mcp.json") }, data: { command: "node" } };
    const plan = await (await connector("codex")).exportItems!([item], root);
    expect(plan.files[0]!.content).toContain('model = "selected-model"'); expect(plan.files[0]!.content).toContain('[notice]');
    for (const output of plan.files) write(root, output.path, output.content);
    const loaded = await (await connector("codex")).load(root, "workspace");
    expect(loaded.items.filter((item) => item.kind === "mcp").map((item) => item.id).sort()).toEqual(["mcp:existing", "mcp:new"]);
    expect(loaded.items.find((item) => item.id === "mcp:new")?.data).toMatchObject({ command: "node" });
  });

  it("refuses to silently activate a disabled imported skill during export", async () => {
    const root = workspace(); const file = ".mermaide/skills/manual/SKILL.md"; write(root, file, `---\nname: manual\ndescription: ${description}\n---\nUse AskQuestion.\n`);
    const item: ConfigItem = { kind: "skill", id: "skill:manual", scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { name: "manual", description, inclusion: "disabled" } };
    const plan = await (await connector("claude")).exportItems!([item], root);
    expect(plan.files).toEqual([]); expect(plan.unmapped.length).toBeGreaterThan(0);
  });

  it("retains a current source's manual-only restriction even if the caller's item metadata is older", async () => {
    const root = workspace(); const file = ".mermaide/skills/manual/SKILL.md"; write(root, file, `---\nname: manual\ndescription: ${description}\ndisable-model-invocation: true\n---\nManual instructions.\n`);
    const item: ConfigItem = { kind: "skill", id: "skill:manual", scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { name: "manual", description, inclusion: "auto" } };
    const target = await connector("claude"); const plan = await target.exportItems!([item], root);
    for (const output of plan.files) write(root, output.path, output.content);
    expect((await target.load(root, "workspace")).items.find((item) => item.kind === "skill")?.data).toMatchObject({ inclusion: "manual" });
  });

  it("reports steering fields the target cannot preserve instead of silently dropping them", async () => {
    const root = workspace(); const file = ".mermaide/steering/custom.md"; write(root, file, "Instructions.\n");
    const item: ConfigItem = { kind: "steering", id: "steering:custom", scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { inclusion: "always", futureBehavior: "must be retained" } };
    const plan = await (await connector("cursor")).exportItems!([item], root);
    expect(plan.files).toEqual([]); expect(plan.unmapped[0]?.reason).toContain("futureBehavior");
  });

  it("refuses Cursor manual steering with a description that would make Cursor invoke it automatically", async () => {
    const root = workspace(); const file = ".mermaide/steering/manual.md"; write(root, file, "Manual instructions.\n");
    const item: ConfigItem = { kind: "steering", id: "steering:manual", scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { inclusion: "manual", description: "Manually selected instructions." } };
    const plan = await (await connector("cursor")).exportItems!([item], root);
    expect(plan.files).toEqual([]); expect(plan.unmapped.length).toBeGreaterThan(0);
  });
  it.each(["claude", "cursor", "codex", "gemini", "opencode"])("round-trips normalized MCP values through %s without writing while planning", async (id) => {
    const { normalizedConnectorItem } = await import("../src/external-connectors.ts");
    const source = await connector(id);
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), fc.array(fc.string({ maxLength: 16 }), { maxLength: 3 }), async (name, args) => {
      const root = workspace();
      const item: ConfigItem = { kind: "mcp", id: `mcp:${name}`, scope: "workspace", source: { connector: "mermaide", path: join(root, ".mermaide/settings/mcp.json") }, data: { command: "node", args, env: { MODE: "safe" } } };
      const plan = await source.exportItems!([item], root);
      expect(plan.unmapped).toEqual([]); expect(plan.files.length).toBeGreaterThan(0);
      expect(plan.files.every((file) => !existsSync(join(root, file.path)))).toBe(true);
      for (const file of plan.files) write(root, file.path, file.content);
      const loaded = await source.load(root, "workspace");
      expect(normalizedConnectorItem(loaded.items.find((candidate) => candidate.kind === "mcp")!)).toEqual(normalizedConnectorItem(item));
    }), { numRuns: 20 });
  });

  it.each(["claude", "cursor", "windsurf", "cline", "copilot"])("round-trips native file-match steering through %s", async (id) => {
    const { normalizedConnectorItem, readConnectorItemBody } = await import("../src/external-connectors.ts"); const source = await connector(id);
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), async (name) => {
      const root = workspace(); const file = `.mermaide/steering/${name}.md`;
      write(root, file, "---\ninclusion: fileMatch\nfileMatchPattern: [src/**]\n---\nScoped instructions.\n");
      const item: ConfigItem = { kind: "steering", id: `steering:${name}`, scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { inclusion: "fileMatch", fileMatchPattern: ["src/**"] } };
      const plan = await source.exportItems!([item], root); expect(plan.unmapped).toEqual([]);
      for (const output of plan.files) write(root, output.path, output.content);
      const loaded = await source.load(root, "workspace");
      const imported = loaded.items.find((candidate) => candidate.kind === "steering")!;
      expect(normalizedConnectorItem(imported)).toEqual(normalizedConnectorItem(item));
      expect(readConnectorItemBody(imported, root)).toBe(readConnectorItemBody(item, root));
    }), { numRuns: 10 });
  });

  it.each(["claude", "cursor", "codex", "gemini", "opencode", "windsurf", "cline", "copilot", "agents-skills"])("round-trips native manual skills through %s or explicitly reports unsupported kinds", async (id) => {
    const { readConnectorItemBody } = await import("../src/external-connectors.ts"); const source = await connector(id);
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), async (name) => {
      const root = workspace(); const file = `.mermaide/skills/${name}/SKILL.md`;
      write(root, file, `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: true\nmetadata:\n  version: 1.0.0\n  fixture: ${name}\n---\nManual instructions for ${name}.\n`);
      const item: ConfigItem = { kind: "skill", id: `skill:${name}`, scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { name, description, "disable-model-invocation": true, metadata: { version: "1.0.0", fixture: name } } };
      const plan = await source.exportItems!([item], root);
      if (plan.unmapped.length > 0) { expect(plan.files).toEqual([]); return; }
      for (const output of plan.files) write(root, output.path, output.content);
      const imported = (await source.load(root, "workspace")).items.find((candidate) => candidate.kind === "skill")!;
      expect(imported.data).toMatchObject({ inclusion: "manual", name, description, metadata: { version: "1.0.0", fixture: name } });
      expect(readConnectorItemBody(imported, root)).toBe(readConnectorItemBody(item, root));
    }), { numRuns: 10 });
  });

  it("round-trips native spec-kit constitutions as read-only steering", async () => {
    const { readConnectorItemBody, normalizedConnectorItem } = await import("../src/external-connectors.ts"); const source = await connector("spec-kit");
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9]{0,16}$/), async (word) => {
      const root = workspace(); const file = ".mermaide/steering/constitution.md"; write(root, file, `Constitution ${word}.\n`);
      const item: ConfigItem = { kind: "steering", id: "steering:constitution", scope: "workspace", source: { connector: "mermaide", path: join(root, file) }, data: { inclusion: "always" } };
      const plan = await source.exportItems!([item], root); expect(plan.unmapped).toEqual([]);
      for (const output of plan.files) write(root, output.path, output.content);
      const imported = (await source.load(root, "workspace")).items.find((candidate) => candidate.kind === "steering")!;
      expect(normalizedConnectorItem(imported)).toEqual(normalizedConnectorItem(item));
      expect(readConnectorItemBody(imported, root)).toBe(readConnectorItemBody(item, root));
    }), { numRuns: 10 });
  });
});
