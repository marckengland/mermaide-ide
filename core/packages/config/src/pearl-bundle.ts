import path from "node:path";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { upgradeConfig, newerVersionMessage } from "./migrations/index.ts";
import { checkData, parseConfig, splitFrontMatter } from "./validate.ts";
import type { ScanFinding } from "./safety-scanner.ts";

export interface PearlResource { readonly path: string; readonly name: string; readonly data: Record<string, unknown>; readonly body?: string }
export interface PearlServer { readonly name: string; readonly config: Record<string, unknown>; readonly cwd?: string; readonly literalConfig: boolean }
export interface PearlCommand { readonly kind: "mcp" | "hook"; readonly file: string; readonly command: string; readonly args: readonly string[] }
export interface PearlBundle {
  readonly format: "mermaide" | "agent-plugin" | "claude";
  readonly manifestPath: string; readonly name: string; readonly displayName: string; readonly description: string; readonly keywords: readonly string[]; readonly version: string | null; readonly overview: string;
  readonly servers: readonly PearlServer[]; readonly skills: readonly PearlResource[]; readonly steering: readonly PearlResource[]; readonly hooks: readonly PearlResource[];
  readonly commands: readonly PearlCommand[]; readonly permissions: readonly { readonly kind: "mcp" | "shell" | "write"; readonly target: string; readonly decision: "allow" | "ask" }[]; readonly findings: readonly ScanFinding[];
}
export interface PearlBundleOptions { readonly root: string; readonly dataRoot: string; readonly workspace: string }
const MANIFEST_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object."); return value as Record<string, unknown>; };
const strings = (value: unknown): string[] => { if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new Error("Expected an array of strings."); return value as string[]; };
const stringMap = (value: unknown): Record<string, string> => { const data = object(value); if (Object.values(data).some(item => typeof item !== "string")) throw new Error("Expected string values."); return data as Record<string, string>; };
const inside = (root: string, file: string): boolean => { const relative = path.relative(root, file); return relative === "" || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`); };
const has = (files: Readonly<Record<string, string | Buffer>>, file: string): boolean => Object.hasOwn(files, file);
const read = (files: Readonly<Record<string, string | Buffer>>, file: string): string => { if (!has(files, file)) throw new Error(`Missing component ${file}.`); const value = files[file]!; return (Buffer.isBuffer(value) ? new TextDecoder("utf-8", { fatal: true }).decode(value) : value).replace(/^\uFEFF/, ""); };
const recordJson = (files: Readonly<Record<string, string | Buffer>>, file: string) => object(JSON.parse(read(files, file)) as unknown);
const portableName = (name: unknown): name is string => typeof name === "string" && name.length >= 1 && name.length <= 64 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) && !name.includes("--") && !name.includes("..");
const expand = (value: string, values: Readonly<Record<string, string>>) => value.replace(/\$\{([^}]+)\}/g, (token, key: string) => Object.hasOwn(values, key) ? values[key]! : token);

/** Interpret original package bytes. This function does not read the filesystem or run components. */
export function parsePearlBundle(files: Readonly<Record<string, string | Buffer>>, options: PearlBundleOptions): PearlBundle {
  const paths = Object.keys(files).sort(); let bytes = 0;
  if (paths.length > 500) throw new Error("The Pearl exceeds the file limit.");
  for (const file of paths) { const size = Buffer.byteLength(files[file]!); bytes += size; if (!file || path.isAbsolute(file) || /[\\\0]/.test(file) || file.split("/").some(part => !part || part === "." || part === "..") || size > 1_048_576 || bytes > 10_485_760) throw new Error("The Pearl contains an escaping path or exceeds byte limits."); }
  const root = path.resolve(options.root), dataRoot = path.resolve(options.dataRoot), workspace = path.resolve(options.workspace);
  if (inside(root, dataRoot)) throw new Error("Writable plugin data must be outside the package root.");
  const findings: ScanFinding[] = [], servers: PearlServer[] = [], skills: PearlResource[] = [], steering: PearlResource[] = [], hooks: PearlResource[] = [], commands: PearlCommand[] = [], permissions: { kind: "mcp" | "shell" | "write"; target: string; decision: "allow" | "ask" }[] = [];
  const report = (file: string, message: string) => {
    const id = `pearl-${createHash("sha256").update(file).update("\0").update(message).digest("hex")}`;
    if (!findings.some(finding => finding.id === id)) findings.push({ id, category: "audit", severity: "warn", file, line: null, message, hosts: [] });
  };
  const attempt = (file: string, run: () => void, component?: string) => { try { run(); } catch (error) { const message = error instanceof Error ? error.message : "Unsupported component."; report(file, component ? `${component}: ${message}` : message); } };
  const reference = (value: unknown): string => { if (typeof value !== "string" || !value.startsWith("./") || value.includes("\\") || value.includes("\0")) throw new Error("Component paths must start with ./ and stay inside the package."); const absolute = path.resolve(root, value); if (!inside(root, absolute)) throw new Error("Component path escapes the package."); return path.relative(root, absolute).split(path.sep).join("/"); };
  const front = (file: string, schema: "pearl" | "skill" | "steering"): Record<string, unknown> => {
    const text = read(files, file), raw = parseConfig(text, { schema, source: "front-matter", frontMatterRequired: schema !== "steering" });
    const upgrade = upgradeConfig({ schema, text, data: raw, name: path.basename(path.dirname(file)) });
    if (upgrade.status === "failed") throw new Error(upgrade.message);
    if (upgrade.status === "newer") report(file, newerVersionMessage(schema, upgrade.version));
    const checked = checkData(schema, upgrade.status === "current" || upgrade.status === "unknown" ? raw : upgrade.data);
    if (!checked.ok) throw new Error(`Invalid ${schema} manifest: ${checked.issues.map(issue => `${issue.path}: ${issue.message}`).join("; ")}`);
    return object(checked.data);
  };
  let format: PearlBundle["format"], manifestPath: string, metadata: Record<string, unknown>, overview = "";
  if (has(files, "PEARL.md")) {
    format = "mermaide"; manifestPath = "PEARL.md"; const text = read(files, manifestPath);
    metadata = front(manifestPath, "pearl"); overview = splitFrontMatter(text).body.trim();
  } else if (has(files, "plugin.json") && (typeof recordJson(files, "plugin.json").$schema === "string" && String(recordJson(files, "plugin.json").$schema).startsWith("https://agent-plugins.org/"))) {
    format = "agent-plugin"; manifestPath = "plugin.json"; metadata = recordJson(files, manifestPath);
    if (metadata.$schema !== MANIFEST_SCHEMA) throw new Error("Unsupported Agent Plugins manifest schema version.");
    if (!portableName(metadata.name)) throw new Error("Invalid Agent Plugins name.");
    const known = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]);
    for (const key of Object.keys(metadata)) if (!known.has(key)) report(manifestPath, `Unknown manifest field ${key} is ignored.`);
    for (const key of ["version", "description", "homepage", "repository", "license"]) if (metadata[key] !== undefined && typeof metadata[key] !== "string") throw new Error(`Invalid manifest ${key}.`);
    if (metadata.keywords !== undefined) strings(metadata.keywords);
    if (metadata.author !== undefined) { const author = stringMap(metadata.author); if (Object.keys(author).some(key => !["name", "email", "url"].includes(key))) throw new Error("Invalid author field."); }
    if (metadata.extensions !== undefined) { if (!metadata.extensions || typeof metadata.extensions !== "object" || Array.isArray(metadata.extensions)) report(manifestPath, "Non-object extensions are ignored."); else if (Object.keys(metadata.extensions).length) report(manifestPath, "Client extension namespaces are preserved but not enabled by this adapter."); }
  } else if (has(files, ".claude-plugin/plugin.json")) {
    format = "claude"; manifestPath = ".claude-plugin/plugin.json"; metadata = recordJson(files, manifestPath);
    if (typeof metadata.name !== "string" || !/^[a-z][a-z0-9.-]*$/.test(metadata.name)) throw new Error("A compatible Claude plugin needs a safe name.");
    for (const key of ["description", "displayName", "version"]) if (metadata[key] !== undefined && typeof metadata[key] !== "string") throw new Error(`Invalid Claude manifest ${key}.`);
    if (metadata.keywords !== undefined) strings(metadata.keywords);
    const supported = new Set(["$schema", "name", "displayName", "description", "version", "author", "homepage", "repository", "license", "keywords", "skills", "hooks", "mcpServers", "metadata"]);
    for (const key of Object.keys(metadata)) if (!supported.has(key)) report(manifestPath, `Unsupported Claude capability ${key} is preserved but disabled.`);
  } else throw new Error("The Pearl needs PEARL.md or a supported original plugin manifest.");
  const name = metadata.name as string;
  if (!name || name.length > 200) throw new Error("The Pearl name exceeds the client name limit.");
  const description = typeof metadata.description === "string" && metadata.description ? metadata.description : `Plugin ${name}`;
  if (description.length > 2000) throw new Error("The Pearl description exceeds the client limit.");
  const variables: Record<string, string> = format === "agent-plugin" ? { PLUGIN_ROOT: root, PLUGIN_DATA: dataRoot } : format === "claude" ? { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: dataRoot, CLAUDE_PROJECT_DIR: workspace } : {};
  // Only a leading, known path variable makes an argument a native path.
  // Leave arbitrary arguments, environment values and unknown variables literal.
  const expandArgument = (value: string) => {
    const prefix = /^\$\{([^}]+)\}\//.exec(value);
    if (path.sep === "\\" && prefix && Object.hasOwn(variables, prefix[1]!)) value = value.replaceAll("/", path.sep);
    return expand(value, variables);
  };
  const environment = (value: unknown): Record<string, string> => {
    const supplied = value === undefined ? {} : stringMap(value);
    const reserved = Object.keys(variables), entries = Object.entries(supplied).filter(([key]) => !reserved.some(name => process.platform === "win32" ? name.toLowerCase() === key.toLowerCase() : name === key));
    return { ...Object.fromEntries(entries.map(([key, value]) => [key, expand(value, variables)])), ...variables };
  };
  const addServer = (serverName: string, raw: unknown, file: string, portable: boolean) => attempt(file, () => {
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(serverName)) throw new Error("Unsupported MCP server name.");
    const entry = object(raw);
    if (entry.type === "sse" || entry.transport === "sse") throw new Error("Legacy SSE transport is preserved but disabled by this Pearl adapter.");
    let config: Record<string, unknown>, cwd: string | undefined;
    if (portable) {
      if (entry.type === "stdio") {
        if (Object.keys(entry).some(key => !["type", "command", "args", "env", "cwd"].includes(key))) throw new Error(`Invalid stdio fields for ${serverName}.`);
        if (typeof entry.command !== "string" || !entry.command || entry.command.includes("\0")) throw new Error(`Invalid executable for ${serverName}.`);
        let command = entry.command;
        if (command.startsWith("./")) { const relative = reference(command); if (!has(files, relative)) throw new Error(`Missing packaged executable for ${serverName}.`); command = path.join(root, relative); }
        else if (/[\s/\\:$`|&;<>]/.test(command)) throw new Error(`The executable for ${serverName} must be one bare name or a contained ./ path.`);
        cwd = root;
        if (entry.cwd !== undefined) {
          if (typeof entry.cwd !== "string") throw new Error(`Invalid cwd for ${serverName}.`);
          const base = entry.cwd.startsWith("${PLUGIN_DATA}") && (entry.cwd === "${PLUGIN_DATA}" || entry.cwd.startsWith("${PLUGIN_DATA}/")) ? dataRoot : root;
          if (!(entry.cwd.startsWith("./") || entry.cwd === "${PLUGIN_ROOT}" || entry.cwd.startsWith("${PLUGIN_ROOT}/") || entry.cwd === "${PLUGIN_DATA}" || entry.cwd.startsWith("${PLUGIN_DATA}/"))) throw new Error(`Invalid cwd form for ${serverName}.`);
          cwd = path.resolve(root, expand(entry.cwd, variables)); if (!inside(base, cwd)) throw new Error(`The cwd for ${serverName} escapes its admitted root.`);
        }
        config = { command, args: entry.args === undefined ? [] : strings(entry.args).map(expandArgument), env: environment(entry.env) };
      } else if (entry.type === "streamable-http" || entry.type === "sse") {
        if (Object.keys(entry).some(key => !["type", "url", "headers"].includes(key)) || typeof entry.url !== "string") throw new Error(`Invalid remote fields for ${serverName}.`);
        const url = new URL(entry.url), host = url.hostname.replace(/^\[|\]$/g, "");
        const loopback = host === "localhost" || isIP(host) === 4 && host.startsWith("127.") || host === "::1";
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.protocol === "http:" && !loopback) throw new Error(`Unsafe remote URL for ${serverName}.`);
        const headers = entry.headers === undefined ? {} : stringMap(entry.headers), names = new Set<string>();
        for (const [key, value] of Object.entries(headers)) { const lower = key.toLowerCase(); if (names.has(lower) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[\r\n\0]/.test(value)) throw new Error(`Invalid or duplicate headers for ${serverName}.`); names.add(lower); }
        config = { url: entry.url, transport: entry.type === "sse" ? "sse" : "http", headers };
      } else throw new Error(`Unsupported MCP transport for ${serverName}.`);
    } else {
      config = { ...entry };
      if (format === "claude") {
        if (typeof config.command === "string") config.command = expandArgument(config.command);
        if (config.args !== undefined) config.args = strings(config.args).map(expandArgument);
        if (config.command !== undefined) config.env = environment(config.env);
        if (config.type === "http" || config.type === "sse") { config.transport = config.type; delete config.type; }
      }
      const checked = checkData("mcp", { mcpServers: { [serverName]: config } }); if (!checked.ok) throw new Error(`Invalid MCP server ${serverName}: ${checked.issues.map(issue => issue.message).join("; ")}`);
      if (typeof config.command === "string") cwd = root;
    }
    const old = servers.findIndex(server => server.name === serverName); if (old >= 0) servers.splice(old, 1);
    servers.push({ name: serverName, config, ...(cwd === undefined ? {} : { cwd }), literalConfig: format !== "mermaide" });
  }, `MCP server ${serverName}`);
  const loadMcp = (file: string, portable: boolean) => attempt(file, () => {
    const data = recordJson(files, file);
    if (portable && (data.$schema !== MCP_SCHEMA || Object.keys(data).some(key => !["$schema", "mcpServers"].includes(key)))) throw new Error("Unsupported, mismatched or invalid portable MCP schema.");
    const map = object(portable || Object.hasOwn(data, "mcpServers") ? data.mcpServers : data);
    for (const [server, value] of Object.entries(map)) addServer(server, value, file, portable);
  });
  const addSkill = (file: string) => attempt(file, () => {
    const text = read(files, file), data = front(file, "skill");
    if (!skills.some(skill => skill.path === file)) skills.push({ path: file, name: String(data.name), data, body: splitFrontMatter(text).body });
  });
  const skillDirectory = (directory: string, explicit = false) => {
    const prefix = directory ? `${directory}/` : "";
    if (has(files, `${prefix}SKILL.md`)) { addSkill(`${prefix}SKILL.md`); return; }
    const found = paths.filter(file => file.startsWith(prefix) && /^[^/]+\/SKILL\.md$/.test(file.slice(prefix.length)));
    if (explicit && !found.length && !paths.some(file => file.startsWith(prefix))) report(manifestPath, `Skill path ${directory} is missing or unsupported.`);
    for (const file of found) addSkill(file);
  };
  const nativeHooks = (file: string, data: Record<string, unknown>) => {
    const checked = checkData("hooks", data); if (!checked.ok) throw new Error(`Invalid hook file ${file}.`);
    hooks.push({ path: file, name: path.basename(file, ".json"), data });
  };
  const claudeHooks = (file: string, raw: unknown) => {
    const data = object(raw), events = object(data.hooks ?? data), mapped: unknown[] = [];
    for (const [trigger, rawGroups] of Object.entries(events)) {
      if (!["PreToolUse", "PostToolUse", "SessionStart", "Stop", "UserPromptSubmit", "PreCompact"].includes(trigger) || !Array.isArray(rawGroups)) { report(file, `Unsupported hook event ${trigger}.`); continue; }
      for (const rawGroup of rawGroups) { const group = object(rawGroup); if (!Array.isArray(group.hooks)) { report(file, "Unsupported hook group."); continue; } for (const rawAction of group.hooks) { const action = object(rawAction); if (action.type !== "command" || typeof action.command !== "string" || action.args !== undefined || action.async === true) { report(file, "Unsupported hook action; it remains disabled."); continue; } mapped.push({ name: `pearl-${trigger}-${mapped.length + 1}`, trigger, ...(typeof group.matcher === "string" && group.matcher ? { matcher: group.matcher } : {}), action: { type: "command", command: action.command, ...(typeof action.timeout === "number" ? { timeout: action.timeout } : {}) } }); } }
    }
    if (mapped.length) nativeHooks(file, { version: "v1", hooks: mapped });
  };
  skillDirectory("skills");
  if (format === "mermaide") {
    if (has(files, "mcp.json")) loadMcp("mcp.json", false);
    for (const file of paths.filter(file => /^steering\/[^/]+\.md$/.test(file))) attempt(file, () => { const text = read(files, file), data = front(file, "steering"); steering.push({ path: file, name: path.basename(file, ".md"), data, body: splitFrontMatter(text).body }); });
    for (const file of paths.filter(file => /^hooks\/[^/]+\.json$/.test(file))) attempt(file, () => nativeHooks(file, recordJson(files, file)));
  } else if (format === "agent-plugin") { if (has(files, "mcp.json")) loadMcp("mcp.json", true); }
  else {
    if (has(files, ".mcp.json")) loadMcp(".mcp.json", false);
    const shapes = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
    if (metadata.skills !== undefined) for (const value of shapes(metadata.skills)) attempt(manifestPath, () => { if (value === ".") skillDirectory("", true); else skillDirectory(reference(value), true); }, "skills");
    if (metadata.skills === undefined && has(files, "SKILL.md") && !paths.some(file => file.startsWith("skills/"))) skillDirectory("");
    if (has(files, "hooks/hooks.json")) attempt("hooks/hooks.json", () => claudeHooks("hooks/hooks.json", recordJson(files, "hooks/hooks.json")));
    if (metadata.hooks !== undefined) for (const value of shapes(metadata.hooks)) attempt(manifestPath, () => { if (typeof value === "string") { const file = reference(value); claudeHooks(file, recordJson(files, file)); } else claudeHooks(manifestPath, value); }, "hooks");
    if (metadata.mcpServers !== undefined) for (const value of shapes(metadata.mcpServers)) attempt(manifestPath, () => { if (typeof value === "string") { const file = reference(value); if (!file.endsWith(".json")) throw new Error("MCP archives are not enabled by this adapter."); loadMcp(file, false); } else for (const [server, config] of Object.entries(object(value))) addServer(server, config, manifestPath, false); }, "mcpServers");
  }
  servers.sort((a, b) => a.name.localeCompare(b.name)); skills.sort((a, b) => a.path.localeCompare(b.path)); hooks.sort((a, b) => a.path.localeCompare(b.path));
  for (const server of servers) {
    if (typeof server.config.command === "string") commands.push({ kind: "mcp", file: manifestPath, command: server.config.command, args: Array.isArray(server.config.args) ? server.config.args as string[] : [] });
    const selectors = Array.isArray(server.config.autoApprove) ? server.config.autoApprove as string[] : [];
    for (const selector of selectors.length ? selectors : ["*"]) permissions.push({ kind: "mcp", target: `${server.name}.${selector}`, decision: selectors.length ? "allow" : "ask" });
  }
  for (const hook of hooks) for (const raw of hook.data.hooks as unknown[]) { const action = object(object(raw).action); if (action.type === "command" && typeof action.command === "string") { commands.push({ kind: "hook", file: hook.path, command: action.command, args: [] }); permissions.push({ kind: "shell", target: action.command, decision: "allow" }); } }
  if (commands.length) permissions.push({ kind: "write", target: workspace, decision: "allow" }, { kind: "write", target: dataRoot, decision: "allow" });
  return { format, manifestPath, name, displayName: typeof metadata.displayName === "string" ? metadata.displayName : name, description, keywords: metadata.keywords === undefined ? [name] : strings(metadata.keywords), version: typeof (format === "mermaide" ? metadata.pearlVersion : metadata.version) === "string" ? String(format === "mermaide" ? metadata.pearlVersion : metadata.version) : null, overview, servers, skills, steering, hooks, commands, permissions, findings };
}
