// The Kiro connector (design: "The connector interface", R32.2). It reads `.kiro/` in the
// workspace and `~/.kiro/` for the user, and never writes there in Read in place mode:
//
//   steering/*.md, specs/<name>/, skills/<name>/SKILL.md, agents/*.md, hooks/*.json,
//   settings/mcp.json    the same format as `.mermaide/`, loaded unchanged
//   settings/permissions.yaml (and permissions.yaml)    a policy layer below `.mermaide`'s
//   hooks/*.kiro.hook    the Kiro IDE's hook format, mapped to v1 hooks
//   agents/*.json        Kiro CLI agents, mapped to agent front-matter (the prompt stays in the file)
//
// Hook matchers keep Kiro's tool names; the alias table (aliases.ts) makes them match Mermaide's
// tools. Whatever has no Mermaide equivalent (a manually triggered hook, an agent's `resources`,
// a tool Mermaide doesn't have, Kiro powers) is reported as unmapped (R32.6).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { agentToolGroups, KIRO_TOOL_ALIASES, unmatchableToolNames } from "./aliases.ts";
import { FileCache, loadMermaideRoot, MAX_CONFIG_FILE_BYTES } from "./mermaide.ts";
import { itemId, type ConfigItem, type ConfigProblem, type ConfigScope, type Connector, type ConnectorLoad, type ConnectorMode, type MirrorFile, type MirrorPlan, type Unmapped } from "./model.ts";
import { schemaIssues } from "./validate.ts";

const KIRO = ".kiro";
/** The folders and files that hold Kiro config (the rest of `~/.kiro` is Kiro's own state: sessions, logs, …). */
const CONFIG_ENTRIES = ["steering", "specs", "hooks", "agents", "skills", "settings/mcp.json", "settings/permissions.yaml", "permissions.yaml", "powers/installed.json"] as const;
const WATCHED = ["steering", "specs", "hooks", "agents", "skills", "settings", "powers"] as const;

function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
const statOf = (file: string) => {
  try {
    return statSync(file);
  } catch {
    return undefined;
  }
};
const isDirectory = (dir: string): boolean => statOf(dir)?.isDirectory() ?? false;
const isFile = (file: string): boolean => statOf(file)?.isFile() ?? false;
const hidden = (name: string): boolean => name.startsWith(".");

/** Every file under a folder, relative with forward slashes, sorted; hidden entries skipped. */
function walk(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const name of list(dir)) {
    if (hidden(name)) continue;
    const full = path.join(dir, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    if (isDirectory(full)) files.push(...walk(full, relative));
    else if (isFile(full)) files.push(relative);
  }
  return files;
}

/** A glob (`**\/*.py`, `src/**\/*.{ts,tsx}`) as an anchored regular expression over a forward-slash path. */
export function globToRegExpSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] ?? "";
    if (char === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "{") {
      const close = glob.indexOf("}", i);
      if (close < 0) out += "\\{";
      else {
        out += `(?:${glob.slice(i + 1, close).split(",").map((part) => globToRegExpSource(part).slice(1, -1)).join("|")})`;
        i = close;
      }
    } else out += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  return `^${out}$`;
}

/** Kiro IDE hook events → Mermaide triggers. `userTriggered` has none: Mermaide hooks run on events only. */
const KIRO_HOOK_EVENTS: Readonly<Record<string, string>> = {
  fileEdited: "PostFileSave",
  fileCreated: "PostFileCreate",
  fileDeleted: "PostFileDelete",
  promptSubmit: "UserPromptSubmit",
  agentStop: "Stop",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  preTaskExecution: "PreTaskExec",
  postTaskExecution: "PostTaskExec",
};
/** Kiro IDE tool categories for tool hooks → Mermaide tool names. */
const KIRO_TOOL_TYPES: Readonly<Record<string, readonly string[]>> = { read: ["read", "ls", "glob", "grep", "lsp"], write: ["write"], shell: ["shell"] };

type Mapped<T> = { readonly ok: true; readonly value: T; readonly notes: readonly string[] } | { readonly ok: false; readonly reason: string };
const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined);

/** A Kiro IDE `.kiro.hook` file as a v1 hook file. */
export function mapKiroIdeHook(json: unknown, fallbackName: string): Mapped<{ version: "v1"; hooks: Record<string, unknown>[] }> {
  const hook = record(json);
  if (!hook) return { ok: false, reason: "isn't a JSON object" };
  const when = record(hook.when);
  const then = record(hook.then);
  const event = typeof when?.type === "string" ? when.type : undefined;
  if (!event) return { ok: false, reason: "has no when.type" };
  const trigger = KIRO_HOOK_EVENTS[event];
  if (!trigger) return { ok: false, reason: event === "userTriggered" ? 'the "userTriggered" (run by hand) event has no Mermaide equivalent: Mermaide hooks run on events' : `the "${event}" event has no Mermaide equivalent` };
  const notes: string[] = [];
  let matcher: string | undefined;
  const patterns = strings(when?.patterns);
  if (patterns && patterns.length > 0) matcher = patterns.map(globToRegExpSource).join("|");
  const toolTypes = strings(when?.toolTypes);
  if (toolTypes && toolTypes.length > 0 && !toolTypes.includes("*")) {
    const names = new Set<string>();
    for (const type of toolTypes) {
      const mapped = KIRO_TOOL_TYPES[type] ?? KIRO_TOOL_ALIASES[type] ?? [];
      if (mapped.length === 0) notes.push(`the tool type "${type}" has no Mermaide tools`);
      for (const name of mapped) names.add(name);
    }
    if (names.size === 0) return { ok: false, reason: `none of its tool types (${toolTypes.join(", ")}) have Mermaide tools` };
    matcher = `^(?:${[...names].sort().join("|")})$`;
  }
  let action: Record<string, unknown>;
  if (then?.type === "askAgent" && typeof then.prompt === "string") action = { type: "agent", prompt: then.prompt };
  else if (then?.type === "runCommand" && typeof then.command === "string") action = { type: "command", command: then.command, ...(typeof then.timeout === "number" && Number.isInteger(then.timeout) && then.timeout > 0 ? { timeout: Math.min(then.timeout, 3600) } : {}) };
  else return { ok: false, reason: `the "${typeof then?.type === "string" ? then.type : "missing"}" action has no Mermaide equivalent` };
  const mapped: Record<string, unknown> = { name: typeof hook.name === "string" && hook.name !== "" ? hook.name : fallbackName, trigger, action };
  if (typeof hook.description === "string") mapped.description = hook.description;
  if (matcher) mapped.matcher = matcher;
  if (typeof hook.enabled === "boolean") mapped.enabled = hook.enabled;
  return { ok: true, value: { version: "v1", hooks: [mapped] }, notes };
}

/** Kiro permission capabilities → Mermaide rule kinds. */
const KIRO_CAPABILITIES: Readonly<Record<string, "read" | "write" | "shell" | "network" | "mcp">> = { shell: "shell", execute_bash: "shell", fs_read: "read", read: "read", fs_write: "write", write: "write", web_fetch: "network", mcp: "mcp" };

/**
 * Kiro's permissions.yaml (`rules: [{ capability, effect, match }]`) as Mermaide's (`version: 1`,
 * `rules: [{ kind, decision, pattern }]`). A file already in Mermaide's format is kept. Rules
 * for capabilities Mermaide has no kind for (`skill`, `subagent`, `web_search`) are reported. MCP
 * targets become `server.tool`, and a URL for web_fetch becomes its host.
 */
export function mapKiroPermissions(data: unknown): Mapped<unknown> {
  const document = record(data);
  if (!document) return { ok: false, reason: "isn't a YAML mapping" };
  if ("version" in document) return { ok: true, value: document, notes: [] };
  if (!Array.isArray(document.rules)) return { ok: false, reason: "has no rules list" };
  const notes: string[] = [];
  const rules: Record<string, unknown>[] = [];
  document.rules.forEach((entry: unknown, index: number) => {
    const rule = record(entry);
    const capability = typeof rule?.capability === "string" ? rule.capability : undefined;
    const decision = rule?.effect === "allow" || rule?.effect === "ask" || rule?.effect === "deny" ? rule.effect : undefined;
    const kind = capability ? KIRO_CAPABILITIES[capability] : undefined;
    if (!kind || !decision) {
      notes.push(`rule ${index + 1} (${capability ?? "no capability"}${decision ? `, ${decision}` : ""}) has no Mermaide equivalent`);
      return;
    }
    const patterns = strings(rule?.match) ?? [kind === "read" || kind === "write" ? "**" : "*"];
    for (const raw of patterns) {
      let pattern = raw;
      if (kind === "mcp") pattern = raw.replace("/", ".");
      // A URL pattern becomes its host pattern (network rules match hosts).
      if (kind === "network") pattern = raw.replace(/^[a-z]+:\/\//i, "").split("/")[0] || "*";
      if (pattern !== "") rules.push({ kind, decision, pattern });
    }
  });
  return { ok: true, value: { version: 1, rules }, notes };
}

/** Kiro CLI agent fields Mermaide agents have; the rest are reported. */
const AGENT_FIELDS = new Set(["name", "description", "prompt", "model", "tools", "mcpServers", "$schema"]);

/** A Kiro CLI agent (`agents/<name>.json`) as Mermaide agent front-matter, plus its prompt. */
export function mapKiroAgent(json: unknown, fallbackName: string): Mapped<{ frontMatter: Record<string, unknown>; prompt: string }> {
  const agent = record(json);
  if (!agent) return { ok: false, reason: "isn't a JSON object" };
  const notes: string[] = [];
  const name = typeof agent.name === "string" && agent.name !== "" ? agent.name : fallbackName;
  const described = typeof agent.description === "string" && agent.description.trim() !== "";
  // Mermaide agents need a description (it's how one is picked); Kiro's is optional.
  const frontMatter: Record<string, unknown> = { name, description: described ? agent.description : `Kiro agent ${name}` };
  if (!described) notes.push("it has no description, so it's described by its name");
  const tools = strings(agent.tools);
  if (tools) {
    const { groups, unmapped } = agentToolGroups(tools);
    frontMatter.tools = groups;
    if (unmapped.length > 0) notes.push(`tools Mermaide doesn't have: ${unmapped.join(", ")}`);
  }
  // Kiro's "auto" is the default model, which is what a Mermaide agent without a model uses.
  if (typeof agent.model === "string" && agent.model !== "auto") {
    if (schemaIssues("agent", { name: "x", description: "x", model: agent.model }).length === 0) frontMatter.model = agent.model;
    else notes.push(`the model "${agent.model}" isn't a provider/model id, so the agent uses its role's model`);
  }
  const servers = record(agent.mcpServers);
  if (servers) {
    const valid: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(servers)) {
      if (schemaIssues("mcp", { mcpServers: { [name]: server } }).length === 0) valid[name] = server;
      else notes.push(`the MCP server "${name}" doesn't match Mermaide's MCP schema`);
    }
    if (Object.keys(valid).length > 0) frontMatter.mcpServers = valid;
  }
  const other = Object.keys(agent).filter((field) => !AGENT_FIELDS.has(field)).sort();
  if (other.length > 0) notes.push(`fields Mermaide agents don't have: ${other.join(", ")}`);
  const prompt = typeof agent.prompt === "string" ? agent.prompt : "";
  if (prompt.startsWith("file://")) notes.push("the prompt is a file:// reference, which isn't copied");
  return { ok: true, value: { frontMatter, prompt }, notes };
}

/** A mapped agent as a `.mermaide/agents/<name>.md` file. */
const agentMarkdown = (mapped: { frontMatter: Record<string, unknown>; prompt: string }): string => `---\n${stringifyYaml(mapped.frontMatter).trimEnd()}\n---\n${mapped.prompt.startsWith("file://") ? "" : mapped.prompt}${mapped.prompt.endsWith("\n") ? "" : "\n"}`;

function readKiroPermissions(file: string): Mapped<unknown> {
  const stat = statOf(file);
  if (stat && stat.size > MAX_CONFIG_FILE_BYTES) return { ok: false, reason: `is over ${MAX_CONFIG_FILE_BYTES / 1024 / 1024} MiB, so it isn't loaded` };
  let data: unknown;
  try {
    data = parseYaml(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: `doesn't parse: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
  return mapKiroPermissions(data);
}

function readJson(file: string): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly message: string } {
  const stat = statOf(file);
  if (stat && stat.size > MAX_CONFIG_FILE_BYTES) return { ok: false, message: `is over ${MAX_CONFIG_FILE_BYTES / 1024 / 1024} MiB, so it isn't loaded` };
  try {
    return { ok: true, data: JSON.parse(readFileSync(file, "utf8")) };
  } catch (error) {
    return { ok: false, message: `doesn't parse: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
}

export class KiroConnector implements Connector {
  readonly id = "kiro" as const;
  readonly modes: readonly ConnectorMode[] = ["off", "read", "import", "sync"];
  readonly aliases = KIRO_TOOL_ALIASES;
  readonly #cache = new FileCache();

  async detect(root: string): Promise<boolean> {
    const dir = path.join(root, KIRO);
    return CONFIG_ENTRIES.some((entry) => statOf(path.join(dir, ...entry.split("/"))) !== undefined);
  }

  watchPaths(root: string): readonly string[] {
    return WATCHED.map((entry) => path.join(root, KIRO, entry)).filter(isDirectory);
  }

  async load(root: string, scope: ConfigScope): Promise<ConnectorLoad> {
    const dir = path.join(root, KIRO);
    const loaded = loadMermaideRoot({ root: dir, scope, cache: this.#cache });
    const items: ConfigItem[] = [];
    const unmapped: Unmapped[] = [];
    const problems: ConfigProblem[] = [...loaded.problems];
    const brokenPermissions: { file: string; error: string }[] = [];
    const report = (file: string, reason: string) => unmapped.push({ connector: this.id, path: file, reason });
    const problem = (file: string, message: string) => problems.push({ file, path: "", message, scope, connector: this.id });

    for (const item of loaded.items) {
      if (item.kind === "permission") {
        items.push({ ...item, id: itemId("permission", `${scope}:kiro:permissions.yaml`) });
        continue;
      }
      items.push(item);
      if (item.kind === "hook") this.#checkMatchers(item, report);
    }
    for (const file of loaded.permissions) if ("error" in file) brokenPermissions.push({ file: file.file, error: file.error });

    // Kiro keeps its permissions under settings/, in its own rule format.
    const permissionsFile = path.join(dir, "settings", "permissions.yaml");
    if (isFile(permissionsFile)) {
      const parsed = readKiroPermissions(permissionsFile);
      if (!parsed.ok) {
        // A file that's there but unusable is a broken layer: everything asks until it's fixed.
        problem(permissionsFile, parsed.reason);
        brokenPermissions.push({ file: permissionsFile, error: parsed.reason });
      } else {
        for (const note of parsed.notes) report(permissionsFile, note);
        // The compiler checks the mapped rules against the schema; a failing file becomes a broken layer.
        items.push({ kind: "permission", id: itemId("permission", `${scope}:kiro`), scope, source: { connector: this.id, path: permissionsFile }, data: parsed.value });
      }
    }

    const hooksDir = path.join(dir, "hooks");
    for (const name of list(hooksDir)) {
      if (hidden(name) || name.endsWith(".json")) continue;
      const file = path.join(hooksDir, name);
      if (!name.endsWith(".kiro.hook")) {
        if (isFile(file)) report(file, "not a hook file (.json or .kiro.hook)");
        continue;
      }
      const hookName = name.slice(0, -".kiro.hook".length);
      const json = readJson(file);
      if (!json.ok) {
        problem(file, json.message);
        continue;
      }
      const mapped = mapKiroIdeHook(json.data, hookName);
      if (!mapped.ok) {
        report(file, mapped.reason);
        continue;
      }
      for (const note of mapped.notes) report(file, note);
      items.push({ kind: "hook", id: itemId("hook", hookName), scope, source: { connector: this.id, path: file }, data: mapped.value });
    }

    const agentsDir = path.join(dir, "agents");
    for (const name of list(agentsDir)) {
      if (hidden(name) || name.endsWith(".md")) continue;
      const file = path.join(agentsDir, name);
      if (!name.endsWith(".json")) {
        if (isFile(file)) report(file, "not an agent file (.md or .json)");
        continue;
      }
      const agentName = name.slice(0, -".json".length);
      const json = readJson(file);
      if (!json.ok) {
        problem(file, json.message);
        continue;
      }
      const mapped = mapKiroAgent(json.data, agentName);
      if (!mapped.ok) {
        report(file, mapped.reason);
        continue;
      }
      for (const note of mapped.notes) report(file, note);
      items.push({ kind: "agent", id: itemId("agent", agentName), scope, source: { connector: this.id, path: file }, data: mapped.value.frontMatter });
    }

    for (const name of list(path.join(dir, "steering"))) {
      const file = path.join(dir, "steering", name);
      if (!hidden(name) && !name.endsWith(".md") && isFile(file)) report(file, "not a steering file (.md)");
    }
    for (const name of list(path.join(dir, "settings"))) {
      const file = path.join(dir, "settings", name);
      if (hidden(name) || name === "mcp.json" || name === "permissions.yaml" || name.endsWith(".lock") || !isFile(file)) continue;
      report(file, "Kiro settings with no Mermaide equivalent");
    }
    const powers = path.join(dir, "powers", "installed.json");
    if (isFile(powers)) {
      const json = readJson(powers);
      const installed = json.ok ? (record(json.data)?.installedPowers ?? record(json.data)?.powers) : undefined;
      const count = Array.isArray(installed) ? installed.length : undefined;
      report(powers, `Kiro powers${count === undefined ? "" : ` (${count})`} become pearls once pearls can be installed (task 10.2)`);
    }
    return { items, unmapped, problems, brokenPermissions };
  }

  #checkMatchers(item: ConfigItem, report: (file: string, reason: string) => void): void {
    const hooks = record(item.data)?.hooks;
    if (!Array.isArray(hooks)) return;
    for (const hook of hooks) {
      const entry = record(hook);
      if (!entry || (entry.trigger !== "PreToolUse" && entry.trigger !== "PostToolUse") || typeof entry.matcher !== "string") continue;
      const missing = unmatchableToolNames(entry.matcher, this.aliases);
      if (missing.length > 0) report(item.source.path, `the hook "${String(entry.name)}" matches tools Mermaide doesn't have: ${missing.join(", ")}`);
    }
  }

  mirror(root: string): MirrorPlan {
    const dir = path.join(root, KIRO);
    const files: MirrorFile[] = [];
    const same = (tool: string, mermaide: string) => files.push({ tool: path.join(dir, ...tool.split("/")), mermaide, sync: true });
    for (const name of list(path.join(dir, "steering"))) if (name.endsWith(".md") && isFile(path.join(dir, "steering", name))) same(`steering/${name}`, `steering/${name}`);
    for (const name of list(path.join(dir, "specs"))) {
      if (hidden(name) || !isDirectory(path.join(dir, "specs", name))) continue;
      for (const file of walk(path.join(dir, "specs", name))) same(`specs/${name}/${file}`, `specs/${name}/${file}`);
    }
    for (const name of list(path.join(dir, "skills"))) {
      if (hidden(name) || !isFile(path.join(dir, "skills", name, "SKILL.md"))) continue;
      for (const file of walk(path.join(dir, "skills", name))) same(`skills/${name}/${file}`, `skills/${name}/${file}`);
    }
    for (const name of list(path.join(dir, "hooks"))) {
      const file = path.join(dir, "hooks", name);
      if (!isFile(file)) continue;
      if (name.endsWith(".json")) same(`hooks/${name}`, `hooks/${name}`);
      else if (name.endsWith(".kiro.hook")) {
        const hookName = name.slice(0, -".kiro.hook".length);
        files.push({ tool: file, mermaide: `hooks/${hookName}.json`, sync: false, convert: (content) => convertIdeHook(content, hookName) });
      }
    }
    for (const name of list(path.join(dir, "agents"))) {
      const file = path.join(dir, "agents", name);
      if (!isFile(file)) continue;
      if (name.endsWith(".md")) same(`agents/${name}`, `agents/${name}`);
      else if (name.endsWith(".json")) {
        const agentName = name.slice(0, -".json".length);
        files.push({ tool: file, mermaide: `agents/${agentName}.md`, sync: false, convert: (content) => convertAgent(content, agentName) });
      }
    }
    if (isFile(path.join(dir, "settings", "mcp.json"))) same("settings/mcp.json", "settings/mcp.json");
    // Kiro's rule format differs from Mermaide's, so permissions are converted on import and never synced.
    const permissions = path.join(dir, "settings", "permissions.yaml");
    if (isFile(permissions)) files.push({ tool: permissions, mermaide: "permissions.yaml", sync: false, convert: convertPermissions });
    return {
      files,
      mermaidePaths: ["steering", "specs", "skills", "hooks", "agents", "settings/mcp.json"],
      toolPathFor: (relative) => {
        const parts = relative.split("/");
        const [top] = parts;
        if (relative === "settings/mcp.json") return path.join(dir, "settings", "mcp.json");
        if (parts.some((part) => part === "" || part === "." || part === ".." || hidden(part))) return undefined;
        // A migration's backup (`<file>.bak-v<N>`) stays in `.mermaide`.
        if (/\.bak-v\d+(\.\d+)?$/.test(relative)) return undefined;
        if ((top === "steering" && parts.length === 2 && relative.endsWith(".md")) || (top === "hooks" && parts.length === 2 && relative.endsWith(".json")) || (top === "agents" && parts.length === 2 && relative.endsWith(".md"))) return path.join(dir, ...parts);
        if ((top === "specs" || top === "skills") && parts.length >= 3) return path.join(dir, ...parts);
        return undefined;
      },
    };
  }
}

function convertPermissions(content: Buffer): Buffer {
  const mapped = mapKiroPermissions(parseYaml(content.toString("utf8")));
  if (!mapped.ok) throw new Error(mapped.reason);
  return Buffer.from(stringifyYaml(mapped.value));
}

/** Throws when the file can't be mapped: Import once reports it instead of copying. */
function convertIdeHook(content: Buffer, name: string): Buffer {
  const mapped = mapKiroIdeHook(JSON.parse(content.toString("utf8")), name);
  if (!mapped.ok) throw new Error(mapped.reason);
  return Buffer.from(`${JSON.stringify(mapped.value, null, 2)}\n`);
}
function convertAgent(content: Buffer, name: string): Buffer {
  const mapped = mapKiroAgent(JSON.parse(content.toString("utf8")), name);
  if (!mapped.ok) throw new Error(mapped.reason);
  return Buffer.from(agentMarkdown(mapped.value));
}
