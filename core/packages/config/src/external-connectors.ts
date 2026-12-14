import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { relativeInside } from "@mermaide/policy";
import { assessImportedSkill } from "./skill-compat.ts";
import { parseConnectorJson } from "./connector-json.ts";
import { itemId, type ConfigItem, type ConfigKind, type ConfigScope, type Connector, type ConnectorExport, type ConnectorId, type ConnectorLoad, type Unmapped } from "./model.ts";
import { MAX_CONFIG_FILE_BYTES } from "./mermaide.ts";
import { splitFrontMatter } from "./validate.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => typeof value === "string" ? value.split(/\s*,\s*/).filter(Boolean) : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const slash = (file: string) => file.split(path.sep).join("/");
const nameOf = (file: string) => path.basename(file).replace(/(?:\.instructions)?\.(?:mdc?|json)$/, "");
const validName = (name: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const skillRoots: Partial<Record<ConnectorId, string>> = { claude: ".claude/skills", cursor: ".cursor/skills", codex: ".codex/skills", gemini: ".gemini/skills", opencode: ".opencode/skills", "agents-skills": ".agents/skills" };
const ruleRoots: Partial<Record<ConnectorId, string>> = { claude: ".claude/rules", cursor: ".cursor/rules", windsurf: ".windsurf/rules", cline: ".clinerules", copilot: ".github/instructions" };
const instructions: Partial<Record<ConnectorId, readonly string[]>> = { claude: ["CLAUDE.md"], gemini: ["GEMINI.md"], windsurf: [".windsurfrules"], cline: [".clinerules"], copilot: [".github/copilot-instructions.md"] };
const roots: Readonly<Record<string, readonly string[]>> = {
  claude: [".claude", "CLAUDE.md", ".mcp.json", ".claude-plugin"], cursor: [".cursor"], codex: [".codex"], gemini: [".gemini", "GEMINI.md"], opencode: [".opencode", "opencode.json", "opencode.jsonc"], "spec-kit": [".specify"], windsurf: [".windsurf", ".windsurfrules"], cline: [".clinerules", ".cline/rules"], copilot: [".github/copilot-instructions.md", ".github/instructions"], "agents-skills": [".agents/skills"],
};

function read(root: string, file: string): string | undefined {
  if (relativeInside(root, file) === undefined) throw new Error("The config source is outside its connector root.");
  let stat;
  try { stat = lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined; throw error; }
  if (stat.isSymbolicLink() || relativeInside(realpathSync(root), realpathSync(file)) === undefined) throw new Error("A connector source crosses a symlink boundary.");
  if (!stat.isFile()) return undefined;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size > MAX_CONFIG_FILE_BYTES) throw new Error("The config source changed or exceeds the 1 MiB read limit.");
    const buffer = Buffer.alloc(current.size + 1);
    let length = 0;
    while (length < buffer.length) { const count = readSync(fd, buffer, length, buffer.length - length, null); if (count === 0) break; length += count; }
    const after = fstatSync(fd);
    if (length !== current.size || after.size !== current.size || after.mtimeMs !== current.mtimeMs || relativeInside(realpathSync(root), realpathSync(file)) === undefined) throw new Error("The config source changed during its bounded read.");
    return buffer.subarray(0, length).toString("utf8");
  }
  finally { closeSync(fd); }
}
function markdown(text: string): { front: Record<string, unknown>; body: string } {
  const split = splitFrontMatter(text.replace(/^\uFEFF/, ""));
  const parsed: unknown = split.frontMatter === undefined ? {} : parseYaml(split.frontMatter, { maxAliasCount: 50 });
  if (!record(parsed)) throw new Error("Front-matter must be an object.");
  return { front: parsed, body: split.body };
}
function serialize(front: Record<string, unknown>, body: string): string { return `---\n${stringifyYaml(front)}---\n${body}`; }

/** Deliberately bounded TOML MCP subset; unsupported syntax is reported, never evaluated. */
function codexMcp(text: string, report: (reason: string) => void): Record<string, unknown> {
  let broken = false;
  const note = (reason: string) => { broken = true; report(reason); };
  const servers: Record<string, Record<string, unknown>> = Object.create(null);
  let current: Record<string, unknown> | undefined;
  for (const original of text.split(/\r?\n/)) {
    const line = original.trim(); if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const table = /^\[mcp_servers\.((?:"(?:[^"\\]|\\.)*")|[A-Za-z0-9_-]+)(?:\.(env|http_headers))?\]\s*(?:#.*)?$/.exec(line);
      current = undefined;
      if (!table) { if (line.startsWith("[mcp_servers")) note("Unsupported Codex MCP TOML table; it is not imported."); continue; }
      const name = table[1]!.startsWith('"') ? String(JSON.parse(table[1]!)) : table[1]!;
      if (["__proto__", "constructor", "prototype"].includes(name)) { report("Unsafe Codex MCP table name."); continue; }
      const server = servers[name] ?? (servers[name] = Object.create(null));
      if (table[2]) { const field = table[2]; current = record(server[field]) ? server[field] : (server[field] = Object.create(null)) as Record<string, unknown>; }
      else current = server;
      continue;
    }
    if (!current) continue;
    const assignment = /^("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!assignment) { note("Unsupported Codex MCP TOML assignment; affected configuration needs review."); continue; }
    const key = assignment[1]!.startsWith('"') ? String(JSON.parse(assignment[1]!)) : assignment[1]!;
    if (["__proto__", "constructor", "prototype"].includes(key)) { report("Unsafe Codex MCP key."); continue; }
    let value = assignment[2]!;
    // Strip comments only outside quoted strings and arrays; JSON strings remain exact.
    let quote = ""; let escaped = false;
    for (let index = 0; index < value.length; index++) { const char = value[index]!; if (escaped) { escaped = false; continue; } if (char === "\\" && quote === '"') { escaped = true; continue; } if (quote) { if (char === quote) quote = ""; } else if (char === '"' || char === "'") quote = char; else if (char === "#") { value = value.slice(0, index).trim(); break; } }
    try { current[key] = value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : JSON.parse(value); }
    catch { note(`Unsupported Codex MCP TOML value for ${key}; it is not imported.`); }
  }
  if (broken) for (const server of Object.values(servers)) server.unmappedSyntax = true;
  return servers;
}

function mcpValue(id: ConnectorId, raw: unknown, report: (reason: string) => void): Record<string, unknown> | undefined {
  if (!record(raw)) { report("An MCP server entry must be an object."); return undefined; }
  const allowed = new Set(["command", "args", "env", "environment", "url", "httpUrl", "headers", "http_headers", "disabled", "enabled", "type", "transport"]);
  const unsupported = Object.keys(raw).filter((key) => !allowed.has(key));
  if (unsupported.length) report(`Unmapped MCP fields: ${unsupported.join(", ")}. The server stays disabled until reviewed.`);
  const mapped: Record<string, unknown> = {};
  if (id === "opencode" && Array.isArray(raw.command)) { const command = strings(raw.command); mapped.command = command[0]; mapped.args = command.slice(1); }
  else if (typeof raw.command === "string") { mapped.command = raw.command; if (Array.isArray(raw.args)) mapped.args = raw.args; }
  const url = typeof raw.httpUrl === "string" ? raw.httpUrl : raw.url;
  if (typeof url === "string") { mapped.url = url; mapped.transport = typeof raw.httpUrl === "string" || raw.type === "http" || raw.type === "remote" || raw.transport === "http" ? "http" : id === "gemini" || raw.type === "sse" || raw.transport === "sse" ? "sse" : "http"; }
  if (record(raw.env ?? raw.environment)) mapped.env = raw.env ?? raw.environment;
  if (record(raw.headers ?? raw.http_headers)) mapped.headers = raw.headers ?? raw.http_headers;
  if (raw.disabled === true || raw.enabled === false || unsupported.length) mapped.disabled = true;
  if (typeof mapped.command !== "string" && typeof mapped.url !== "string") { report("The MCP server has no supported command or URL."); return undefined; }
  return mapped;
}

function mergeCodexExport(existing: string, additions: Record<string, unknown>): { prefix: string; servers: Record<string, unknown> } {
  let unsupported = false;
  const previous = codexMcp(existing, () => { unsupported = true; });
  if (unsupported) throw new Error("The existing Codex MCP syntax cannot be safely merged.");
  let inMcp = false;
  const retained: string[] = [];
  for (const line of existing.split(String.fromCharCode(10))) {
    if (line.trim().startsWith("[")) inMcp = line.trim().startsWith("[mcp_servers.");
    if (!inMcp) retained.push(line);
  }
  return { prefix: retained.join(String.fromCharCode(10)), servers: { ...previous, ...additions } };
}

export class ExternalConnector implements Connector {
  readonly id: ConnectorId;
  readonly modes = ["off", "read"] as const;
  constructor(id: ConnectorId) { this.id = id; }
  async detect(root: string): Promise<boolean> { return (roots[this.id] ?? []).some((relative) => { try { const stat = lstatSync(path.join(root, relative)); return stat.isDirectory() || stat.isFile(); } catch { return false; } }); }
  watchPaths(root: string): readonly string[] { return (roots[this.id] ?? []).map((relative) => path.join(root, relative)).filter((file) => { try { return lstatSync(file).isDirectory() || lstatSync(file).isFile(); } catch { return false; } }); }

  watchesChange(dir: string, relative: string): boolean {
    // These roots also contain frequently updated transcripts, databases and caches.
    // Keep watching the parent so a newly created config file or skill is detected.
    const first = relative.split("/", 1)[0]?.toLowerCase();
    if (!first) return true;
    if (this.id === "codex" && path.basename(dir) === ".codex") return first === "config.toml" || first === "skills";
    if (this.id === "claude" && path.basename(dir) === ".claude") return [".mcp.json", "settings.json", "rules", "skills", "agents", "commands", "plugins"].includes(first);
    return true;
  }

  async load(root: string, scope: ConfigScope): Promise<ConnectorLoad> {
    const items: ConfigItem[] = []; const unmapped: Unmapped[] = []; let visited = 0; let incomplete = false;
    const report = (file: string, reason: string) => unmapped.push({ connector: this.id, path: file, reason });
    const source = (file: string) => ({ connector: this.id, path: file });
    const item = (kind: ConfigKind, name: string, file: string, data: unknown) => items.push({ kind, id: itemId(kind, name), scope, source: source(file), data });
    const text = (relative: string): string | undefined => { const file = path.join(root, relative); try { return read(root, file); } catch (error) { report(file, error instanceof Error ? error.message : "The config source is unavailable."); return undefined; } };
    const scan = (relative: string, accept: (file: string) => void, depth = 0): void => {
      const absolute = path.join(root, relative); let stat;
      try { stat = lstatSync(absolute); } catch { return; }
      if (stat.isSymbolicLink()) { report(absolute, "Connector directory symlinks are not followed."); return; }
      if (!stat.isDirectory()) return;
      if (depth > 12 || visited > 10_000) { incomplete = true; report(absolute, "Connector scan reached its resource limit."); return; }
      let directory;
      try { directory = opendirSync(absolute); } catch { incomplete = true; report(absolute, "Connector directory cannot be read."); return; }
      try { for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) { if (++visited > 10_000) { incomplete = true; report(absolute, "Connector scan reached its resource limit."); break; } const file = slash(path.join(relative, entry.name)); if (entry.isSymbolicLink()) report(path.join(root, file), "Connector source symlinks are not followed."); else if (entry.isDirectory()) scan(file, accept, depth + 1); else if (entry.isFile()) accept(file); } }
      finally { directory.closeSync(); }
    };
    const rule = (relative: string, format = this.id) => {
      const content = text(relative); if (content === undefined) return;
      const file = path.join(root, relative);
      try {
        const { front, body } = markdown(content); const name = nameOf(file);
        let inclusion = typeof front.inclusion === "string" ? front.inclusion : "always";
        let patterns = strings(front.fileMatchPattern ?? front.paths);
        if (format === "cursor") { patterns = strings(front.globs); inclusion = front.alwaysApply === true ? "always" : patterns.length ? "fileMatch" : typeof front.description === "string" && front.description ? "auto" : "manual"; }
        else if (format === "windsurf") { inclusion = front.trigger === "manual" ? "manual" : front.trigger === "model_decision" ? "auto" : front.trigger === "glob" ? "fileMatch" : "always"; patterns = strings(front.globs); }
        else if (format === "copilot" && front.applyTo !== undefined) { patterns = strings(front.applyTo); inclusion = patterns.every((pattern) => pattern === "**" || pattern === "**/*") ? "always" : "fileMatch"; }
        else if (patterns.length) inclusion = "fileMatch";
        const data: Record<string, unknown> = { inclusion, ...(inclusion === "fileMatch" ? { fileMatchPattern: patterns } : {}), ...(typeof front.description === "string" ? { description: front.description } : {}), ...(inclusion === "auto" ? { name, description: typeof front.description === "string" ? front.description : `Imported ${name} instructions.` } : {}) };
        const known = new Set(["version", "inclusion", "fileMatchPattern", "name", "description", "paths", "alwaysApply", "globs", "trigger", "applyTo"]);
        for (const key of Object.keys(front)) if (!known.has(key)) report(file, `Unmapped steering front-matter field: ${key}.`);
        item("steering", name, file, data);
      } catch (error) { report(file, `Invalid rule: ${error instanceof Error ? error.message : "cannot parse"}`); }
    };
    for (const relative of instructions[this.id] ?? []) { const content = text(relative); if (content !== undefined) { if (this.id === "claude" || this.id === "gemini") item("instructions", relative, path.join(root, relative), {}); else rule(relative); } }
    const rules = ruleRoots[this.id]; if (rules) scan(rules, (file) => { if (file.endsWith(this.id === "cursor" ? ".mdc" : ".md")) rule(file); });
    if (this.id === "cline") scan(".cline/rules", (file) => { if (file.endsWith(".md")) rule(file); });
    const skills = skillRoots[this.id];
    const nativeSkill = (relative: string): void => {
      const content = text(relative); if (content === undefined) return;
      const file = path.join(root, relative);
      try {
        const { front, body } = markdown(content); const folder = path.basename(path.dirname(file));
        const assessment = assessImportedSkill({ frontMatter: front, body, folder });
        const name = typeof front.name === "string" && validName(front.name) ? front.name : folder.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        for (const finding of assessment.findings) report(file, finding.message);
        item("skill", name, file, { ...front, ...(front["disable-model-invocation"] !== undefined && typeof front["disable-model-invocation"] !== "boolean" ? { "disable-model-invocation": front["disable-model-invocation"] === 1 || /^(true|yes|on|1)$/i.test(String(front["disable-model-invocation"])) } : {}), name, description: typeof front.description === "string" && front.description ? front.description.slice(0, 1024) : `Imported ${name} skill requiring metadata review before use.`, inclusion: assessment.activation.mode, ...(assessment.activation.mode === "fileMatch" ? { fileMatchPattern: assessment.activation.patterns } : {}), compatibility: assessment });
      } catch (error) { report(file, `Invalid skill: ${error instanceof Error ? error.message : "cannot parse"}`); }
    };
    if (skills) {
      const absolute = path.join(root, skills); let directory;
      try {
        const stat = lstatSync(absolute);
        if (stat.isSymbolicLink()) report(absolute, "Connector directory symlinks are not followed.");
        else if (stat.isDirectory()) directory = opendirSync(absolute);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { incomplete = true; report(absolute, "Connector directory cannot be read."); } }
      if (directory) try {
        for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
          if (++visited > 10_000) { incomplete = true; report(absolute, "Connector scan reached its resource limit."); break; }
          const child = path.join(absolute, entry.name);
          if (entry.isSymbolicLink()) { report(child, "Connector source symlinks are not followed."); continue; }
          if (!entry.isDirectory()) continue;
          if (entry.name === "synced") { report(child, "Host-managed synced skill collections require a separate scoped import."); continue; }
          const relative = slash(path.join(skills, entry.name, "SKILL.md"));
          try {
            const stat = lstatSync(path.join(root, relative));
            if (stat.isSymbolicLink()) report(path.join(root, relative), "Connector source symlinks are not followed.");
            else if (stat.isFile()) nativeSkill(relative);
            else report(child, "Nested skill collections require a separate scoped import.");
          } catch { report(child, "Nested or unsupported skill collections require a separate scoped import."); }
        }
      } finally { directory.closeSync(); }
    }
    for (const kind of ["agent", "command"] as const) {
      const folder = this.id === "claude" ? `.claude/${kind}s` : this.id === "opencode" ? `.opencode/${kind}s` : undefined;
      if (folder) scan(folder, (relative) => { if (!relative.endsWith(".md")) return; const content = text(relative); if (content === undefined) return; const file = path.join(root, relative); try { const { front } = markdown(content); const name = nameOf(file); const data: Record<string, unknown> = { description: typeof front.description === "string" ? front.description : `Imported ${name}.` }; if (kind === "agent") { data.name = name; if (front.tools !== undefined) { const tools = strings(front.tools).flatMap((entry) => entry.split(/\s+/)); data.tools = [...new Set(tools.map((tool) => /^(Read|Grep|Glob|LS|read|grep|glob|ls)$/.test(tool) ? "read" : /^(Write|Edit|write|edit)$/.test(tool) ? "write" : /^(Bash|shell)$/.test(tool) ? "shell" : "").filter(Boolean))]; } } if (kind === "command") for (const key of ["agent", "role", "model", "argument-hint", "version"]) if (front[key] !== undefined) data[key] = front[key]; for (const key of Object.keys(front)) if (!(kind === "command" ? ["description", "agent", "role", "model", "argument-hint", "version"] : ["name", "description", "tools", "version"]).includes(key)) report(file, `Unmapped ${kind} front-matter field: ${key}.`); item(kind, name, file, data); } catch { report(file, `Invalid ${kind} front-matter.`); } });
    }
    const mcp = (file: string, raw: unknown) => { if (!record(raw)) { report(file, "MCP entries must be an object."); return; } for (const [name, value] of Object.entries(raw)) { const mapped = mcpValue(this.id, value, (reason) => report(file, reason)); if (mapped) item("mcp", name, file, mapped); } };
    const json = (relative: string, use: (data: Record<string, unknown>, file: string) => void) => { const content = text(relative); if (content === undefined) return; const file = path.join(root, relative); try { const data: unknown = parseConnectorJson(content); if (!record(data)) throw new Error(); use(data, file); } catch { report(file, "Config must contain a supported JSON object; JSONC and expressions are not evaluated."); } };
    if (this.id === "claude") {
      for (const file of [".mcp.json", ".claude/.mcp.json"]) json(file, (data, absolute) => mcp(absolute, data.mcpServers));
      json(".claude/settings.json", (data, file) => {
        if (!record(data.hooks)) return;
        const supported = new Set(["PreToolUse", "PostToolUse", "SessionStart", "Stop", "UserPromptSubmit", "PreCompact"]);
        const hooks: unknown[] = [];
        for (const [event, groups] of Object.entries(data.hooks)) { if (!supported.has(event) || !Array.isArray(groups)) { report(file, `Unmapped Claude hook event: ${event}.`); continue; } for (const group of groups) { if (!record(group) || !Array.isArray(group.hooks)) { report(file, "Unsupported Claude hook group."); continue; } for (const action of group.hooks) { if (!record(action) || action.type !== "command" || typeof action.command !== "string") { report(file, "Only command Claude hooks are supported."); continue; } hooks.push({ name: `claude-${event}-${hooks.length + 1}`, trigger: event, ...(typeof group.matcher === "string" && group.matcher ? { matcher: group.matcher } : {}), action: { type: "command", command: action.command, ...(typeof action.timeout === "number" ? { timeout: action.timeout } : {}) } }); } } }
        if (hooks.length) item("hook", "claude-settings", file, { version: "v1", hooks });
      });
      const plugin = (relative: string) => json(relative, (data, file) => { const name = typeof data.name === "string" ? data.name : "plugin"; item("pearl", name, file, { name, description: typeof data.description === "string" ? data.description : `Claude plugin ${name}`, keywords: strings(data.keywords).length ? strings(data.keywords) : [name], ...(typeof data.version === "string" ? { pearlVersion: data.version } : {}) }); });
      plugin(".claude-plugin/plugin.json"); scan(".claude/plugins", (file) => { if (file.endsWith("/.claude-plugin/plugin.json")) plugin(file); });
    }
    if (this.id === "cursor") json(".cursor/mcp.json", (data, file) => mcp(file, data.mcpServers));
    if (this.id === "gemini") json(".gemini/settings.json", (data, file) => mcp(file, data.mcpServers));
    if (this.id === "codex") { const content = text(".codex/config.toml"); if (content !== undefined) mcp(path.join(root, ".codex/config.toml"), codexMcp(content, (reason) => report(path.join(root, ".codex/config.toml"), reason))); }
    if (this.id === "opencode") {
      for (const configured of ["opencode.jsonc", "opencode.json"]) json(configured, (data, file) => { if (data.mcp !== undefined) mcp(file, data.mcp); if (record(data.agent ?? data.agents)) for (const [name, value] of Object.entries((data.agent ?? data.agents) as Record<string, unknown>)) { if (!record(value)) { report(file, "Unsupported OpenCode agent."); continue; } const description = typeof value.description === "string" ? value.description : `Imported ${name}.`; item("agent", name, file, { name, description }); if (typeof value.prompt !== "string") report(file, `OpenCode agent ${name} needs a string prompt.`); } });
    }
    if (this.id === "spec-kit") {
      const constitution = text(".specify/memory/constitution.md"); if (constitution !== undefined) item("steering", "constitution", path.join(root, ".specify/memory/constitution.md"), { inclusion: "always" });
      const specs = new Map<string, string[]>(); scan(".specify/specs", (file) => { if (/\/(?:spec|plan|tasks|requirements|design)\.md$/.test(file)) { const folder = path.dirname(file); const files = specs.get(folder) ?? []; files.push(path.basename(file)); specs.set(folder, files); } });
      for (const [folder, files] of specs) item("spec", path.basename(folder), path.join(root, folder), { name: path.basename(folder), files: files.sort(), readOnly: true });
    }
    return { items: incomplete ? [] : items.sort((a, b) => a.id.localeCompare(b.id) || a.source.path.localeCompare(b.source.path)), unmapped };
  }

  async exportItems(items: readonly ConfigItem[], root: string): Promise<ConnectorExport> {
    const files: { path: string; content: string }[] = []; const unmapped: Unmapped[] = [];
    const servers: Record<string, unknown> = Object.create(null);
    const report = (item: ConfigItem, reason: string) => unmapped.push({ connector: this.id, path: item.source.path, reason });
    for (const item of items) {
      const name = item.id.slice(item.kind.length + 1);
      if (!validName(name) && item.kind !== "mcp") { report(item, "The item name cannot be represented safely in the target filename."); continue; }
      const data = record(item.data) ? item.data : {};
      if (item.kind === "steering") {
        const unsupported = Object.keys(data).filter((key) => !["version", "inclusion", "fileMatchPattern", "name", "description"].includes(key));
        if (unsupported.length) { report(item, `Steering export cannot preserve fields: ${unsupported.join(", ")}.`); continue; }
      }
      if (item.kind === "mcp" && ["claude", "cursor", "codex", "gemini", "opencode"].includes(this.id)) {
        const unsupported = Object.keys(data).filter((key) => !["command", "args", "env", "url", "headers", "disabled", "transport"].includes(key));
        if (unsupported.length) { report(item, `MCP export cannot preserve fields: ${unsupported.join(", ")}.`); continue; }
        if (this.id === "opencode") servers[name] = typeof data.command === "string" ? { type: "local", command: [data.command, ...strings(data.args)], ...(data.env ? { environment: data.env } : {}), ...(data.disabled === true ? { enabled: false } : {}) } : { type: "remote", url: data.url, ...(data.headers ? { headers: data.headers } : {}), ...(data.disabled === true ? { enabled: false } : {}) };
        else if (this.id === "gemini") { const { url, transport, ...rest } = data; servers[name] = { ...rest, ...(url ? { [transport === "sse" ? "url" : "httpUrl"]: url } : {}) }; }
        else if (this.id === "codex") { const { disabled, headers, transport: _transport, ...rest } = data; servers[name] = { ...rest, ...(disabled === true ? { enabled: false } : {}), ...(headers ? { http_headers: headers } : {}) }; }
        else { const { transport, ...rest } = data; servers[name] = { ...rest, ...(data.url ? { type: transport === "sse" ? "sse" : "http" } : {}) }; }
        continue;
      }
      if (!(item.kind === "skill" && skillRoots[this.id]) && !(item.kind === "steering" && (ruleRoots[this.id] || this.id === "spec-kit" && name === "constitution"))) { report(item, `The ${this.id} format cannot represent this ${item.kind} item without changing its meaning.`); continue; }
      let content: string | undefined;
      try { content = read(root, item.source.path); } catch { /* The plan reports unavailable sources. */ }
      if (content === undefined) { report(item, "The source body is unavailable inside the export workspace."); continue; }
      const { front: sourceFront, body } = markdown(content);
      if (item.kind === "skill" && (data.inclusion === "disabled" || data.inclusion === "always" || record(data.compatibility) && data.compatibility.disabled === true)) { report(item, "The target cannot preserve disabled or always-on skill activation without a reviewed activation change."); continue; }
      if (item.kind === "skill" && skillRoots[this.id]) {
        const assessed = assessImportedSkill({ frontMatter: sourceFront, body, folder: path.basename(path.dirname(item.source.path)) });
        const { compatibility: _compatibility, inclusion, fileMatchPattern, ...front } = data;
        const manual = inclusion === "manual" || assessed.requestedActivation.mode === "manual";
        const patterns = assessed.requestedActivation.mode === "fileMatch" ? assessed.requestedActivation.patterns : inclusion === "fileMatch" ? strings(fileMatchPattern) : [];
        const merged: Record<string, unknown> = { ...sourceFront, ...front, ...(manual ? { "disable-model-invocation": true } : {}), ...(patterns.length ? { paths: patterns } : {}) };
        delete merged.compatibility; delete merged.inclusion; delete merged.fileMatchPattern;
        files.push({ path: `${skillRoots[this.id]}/${name}/SKILL.md`, content: serialize(merged, body) }); continue;
      }
      if (item.kind === "steering" && ruleRoots[this.id]) {
        const mode = typeof data.inclusion === "string" ? data.inclusion : "always"; const patterns = strings(data.fileMatchPattern);
        if (this.id === "cursor" && mode === "manual" && typeof data.description === "string" && data.description.length > 0) { report(item, "Cursor treats a description without globs as automatic selection; this manual rule needs an explicit metadata change before export."); continue; }
        if (["claude", "cline", "copilot"].includes(this.id) && !["always", "fileMatch"].includes(mode)) { report(item, "The target cannot preserve this steering activation mode."); continue; }
        let front: Record<string, unknown> = { ...(typeof data.description === "string" ? { description: data.description } : {}) };
        if (this.id === "cursor") front = { ...front, alwaysApply: mode === "always", ...(mode === "fileMatch" ? { globs: patterns } : {}), ...(mode === "auto" ? { description: data.description ?? `Instructions for ${name}.` } : {}) };
        else if (this.id === "windsurf") front = { ...front, trigger: mode === "always" ? "always_on" : mode === "auto" ? "model_decision" : mode === "fileMatch" ? "glob" : "manual", ...(mode === "fileMatch" ? { globs: patterns } : {}) };
        else if (this.id === "copilot") front = { ...front, applyTo: mode === "always" ? "**" : patterns.join(", ") };
        else if (mode === "fileMatch") front.paths = patterns;
        files.push({ path: `${ruleRoots[this.id]}/${name}${this.id === "cursor" ? ".mdc" : this.id === "copilot" ? ".instructions.md" : ".md"}`, content: serialize(front, body) }); continue;
      }
      if (this.id === "spec-kit" && item.kind === "steering" && name === "constitution" && (data.inclusion === undefined || data.inclusion === "always")) { files.push({ path: ".specify/memory/constitution.md", content: body }); continue; }
      report(item, `The ${this.id} format cannot represent this ${item.kind} item without changing its meaning.`);
    }
    if (Object.keys(servers).length) {
      if (this.id === "codex") {
        let merged: { prefix: string; servers: Record<string, unknown> };
        try { merged = mergeCodexExport(read(root, path.join(root, ".codex/config.toml")) ?? "", servers); }
        catch { unmapped.push({ connector: this.id, path: path.join(root, ".codex/config.toml"), reason: "The existing Codex destination cannot be safely merged; resolve it explicitly." }); return { files, unmapped }; }
        const sections: string[] = merged.prefix ? [merged.prefix] : []; for (const [name, raw] of Object.entries(merged.servers)) { if (!record(raw)) continue; sections.push(`[mcp_servers.${JSON.stringify(name)}]`); for (const [key, value] of Object.entries(raw)) if (!record(value)) sections.push(`${key} = ${JSON.stringify(value)}`); for (const [key, value] of Object.entries(raw)) if (record(value)) { sections.push(`[mcp_servers.${JSON.stringify(name)}.${key}]`); for (const [entry, configured] of Object.entries(value)) sections.push(`${JSON.stringify(entry)} = ${JSON.stringify(configured)}`); } } files.push({ path: ".codex/config.toml", content: sections.join("\n") + "\n" }); }
      else {
        const target = this.id === "claude" ? ".mcp.json" : this.id === "cursor" ? ".cursor/mcp.json" : this.id === "gemini" ? ".gemini/settings.json" : "opencode.json";
        const key = this.id === "opencode" ? "mcp" : "mcpServers";
        try {
          const previous = read(root, path.join(root, target));
          const existing: unknown = previous === undefined ? {} : parseConnectorJson(previous);
          if (!record(existing)) throw new Error();
          const merged = { ...existing, [key]: { ...(record(existing[key]) ? existing[key] : {}), ...servers } };
          files.push({ path: target, content: JSON.stringify(merged, null, 2) + String.fromCharCode(10) });
        } catch { unmapped.push({ connector: this.id, path: path.join(root, target), reason: "The existing destination cannot be safely merged; resolve it explicitly before exporting." }); }
      }
    }
    return { files, unmapped };
  }
}

/** Read only the selected item body; callers apply their current read policy first. */
export function readConnectorItemBody(item: ConfigItem, root: string): string | undefined {
  const content = read(root, item.source.path);
  if (content === undefined) return undefined;
  if (item.kind === "agent" && item.source.connector === "opencode" && /[.]jsonc?$/.test(item.source.path)) {
    const data = parseConnectorJson(content);
    const name = item.id.slice("agent:".length);
    const agents = record(data) && record(data.agent ?? data.agents) ? (data.agent ?? data.agents) as Record<string, unknown> : {};
    const selected = agents[name];
    return record(selected) && typeof selected.prompt === "string" ? selected.prompt : undefined;
  }
  if (/[.]mdc?$/.test(item.source.path) || item.kind === "instructions") return markdown(content).body;
  return undefined;
}

export const remainingConnectors = (): Connector[] => ["claude", "cursor", "codex", "gemini", "opencode", "spec-kit", "windsurf", "cline", "copilot", "agents-skills"].map((id) => new ExternalConnector(id as ConnectorId));
/** Semantic normalization for format round trips; provenance and compatibility findings are separate. */
export function normalizedConnectorItem(item: ConfigItem): unknown {
  const data = record(item.data) ? item.data : {};
  if (item.kind === "mcp") return { kind: item.kind, id: item.id, data: { ...(typeof data.command === "string" ? { command: data.command } : {}), ...(typeof data.url === "string" ? { url: data.url, transport: data.transport ?? "http" } : {}), ...(strings(data.args).length ? { args: data.args } : {}), ...(record(data.env) && Object.keys(data.env).length ? { env: data.env } : {}), ...(record(data.headers) && Object.keys(data.headers).length ? { headers: data.headers } : {}), ...(data.disabled === true ? { disabled: true } : {}) } };
  return { kind: item.kind, id: item.id, data: { inclusion: data.inclusion ?? "always", ...(data.fileMatchPattern ? { fileMatchPattern: strings(data.fileMatchPattern) } : {}), ...(data.description ? { description: data.description } : {}) } };
}
