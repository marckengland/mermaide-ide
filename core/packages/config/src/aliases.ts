// Tool-name aliases (design: "The connector interface", `aliases?: ToolAliasMap`). Hooks and
// agents written for Kiro name Kiro's tools: the CLI's (`fs_write`, `execute_bash`) and the IDE's
// (`fsWrite`, `executeBash`, `str_replace`). The table maps each to Mermaide's tools, so a hook
// matcher keeps working whichever names it uses, and a copied hook file works in both tools
// without rewriting. Names Mermaide has no tool for map to `[]`; the connector reports hooks and
// agents that use them as unmapped (R32.6).
import type { ToolAliasMap } from "./model.ts";

/** Mermaide's built-in tools (the engine's and @mermaide/tools'). */
export const MERMAIDE_TOOLS = ["read", "write", "ls", "glob", "grep", "lsp", "shell", "todo", "task", "question"] as const;
export type MermaideTool = (typeof MERMAIDE_TOOLS)[number];
const isMermaideTool = (name: string): name is MermaideTool => (MERMAIDE_TOOLS as readonly string[]).includes(name);

/** Kiro's tool names (Kiro CLI and Kiro IDE) → Mermaide's. */
export const KIRO_TOOL_ALIASES: ToolAliasMap = {
  // Kiro CLI
  fs_read: ["read", "ls", "grep"],
  fs_write: ["write"],
  execute_bash: ["shell"],
  execute_cmd: ["shell"],
  grep: ["grep"],
  glob: ["glob"],
  code: ["lsp"],
  todo_list: ["todo"],
  use_subagent: ["task"],
  delegate: ["task"],
  web_fetch: [],
  web_search: [],
  introspect: [],
  knowledge: [],
  use_aws: [],
  report: [],
  thinking: [],
  session: [],
  tool_search: [],
  // Kiro IDE
  read_file: ["read"],
  readFile: ["read"],
  read_multiple_files: ["read"],
  readMultipleFiles: ["read"],
  read_code: ["read"],
  readCode: ["read"],
  fsWrite: ["write"],
  fs_append: ["write"],
  fsAppend: ["write"],
  str_replace: ["write"],
  strReplace: ["write"],
  delete_file: ["write"],
  deleteFile: ["write"],
  smart_relocate: ["write"],
  semantic_rename: ["write"],
  executeBash: ["shell"],
  execute_pwsh: ["shell"],
  executePwsh: ["shell"],
  list_directory: ["ls"],
  listDirectory: ["ls"],
  file_search: ["glob"],
  fileSearch: ["glob"],
  grep_search: ["grep"],
  grepSearch: ["grep"],
  get_diagnostics: ["lsp"],
  getDiagnostics: ["lsp"],
  invoke_sub_agent: ["task"],
  invokeSubAgent: ["task"],
  user_input: ["question"],
  userInput: ["question"],
  webFetch: [],
  remote_web_search: [],
  control_bash_process: [],
  get_process_output: [],
  list_processes: [],
};

/**
 * The names a matcher may use for a Mermaide tool: its own and every alias that maps to it, from
 * each table given.
 */
export function toolNames(tool: string, tables: readonly ToolAliasMap[] = [KIRO_TOOL_ALIASES]): string[] {
  const names = new Set<string>([tool]);
  for (const table of tables) for (const [alias, targets] of Object.entries(table)) if (targets.includes(tool)) names.add(alias);
  return [...names].sort();
}

/**
 * Whether a hook's tool matcher (a regular expression) matches a Mermaide tool, by its own name
 * or any alias. The hook engine (task 4.5) calls this for PreToolUse and PostToolUse hooks. A
 * matcher that isn't a valid expression matches nothing.
 */
export function matchesTool(input: { readonly matcher: string; readonly tool: string; readonly tables?: readonly ToolAliasMap[] }): boolean {
  let pattern: RegExp;
  try {
    pattern = new RegExp(input.matcher);
  } catch {
    return false;
  }
  return toolNames(input.tool, input.tables).some((name) => pattern.test(name));
}

/**
 * The literal tool names in a matcher that's a plain list of names (`fs_write|execute_bash`,
 * `^(?:fs_write)$`). A matcher with other regex syntax returns none: only plain names can be
 * checked. MCP tools (`@server/tool`) aren't built-in names and are skipped.
 */
export function literalToolNames(matcher: string): string[] {
  let body = matcher.trim();
  if (body.startsWith("^")) body = body.slice(1);
  if (body.endsWith("$") && !body.endsWith("\\$")) body = body.slice(0, -1);
  if (body.startsWith("(") && body.endsWith(")")) body = body.slice(body.startsWith("(?:") ? 3 : 1, -1);
  const names = body.split("|");
  return names.every((name) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) ? names : [];
}

/** Names in a tool matcher Mermaide can't match: aliases without a Mermaide tool, and names no table knows. */
export function unmatchableToolNames(matcher: string, table: ToolAliasMap): string[] {
  return literalToolNames(matcher).filter((name) => (isMermaideTool(name) ? false : name in table ? (table[name] ?? []).length === 0 : true));
}

/** Mermaide's agent tool groups (agent schema `tools`: read, write, shell, web, mcp:<server>). */
export type AgentToolGroup = "read" | "write" | "shell" | "web";
const GROUP_OF: Readonly<Record<MermaideTool, AgentToolGroup | undefined>> = { read: "read", ls: "read", glob: "read", grep: "read", lsp: "read", write: "write", shell: "shell", todo: undefined, task: undefined, question: undefined };
/** Kiro tool names that are web tools, which Mermaide agents get as the `web` group. */
const WEB_TOOLS: ReadonlySet<string> = new Set(["web_fetch", "web_search", "webFetch", "remote_web_search"]);

/**
 * A Kiro agent's `tools` list as Mermaide agent tool groups. `*` and `@builtin` are every
 * built-in group; `@server` and `@server/tool` are `mcp:server`. Returns the groups and the
 * names that have no group.
 */
export function agentToolGroups(tools: readonly string[], table: ToolAliasMap = KIRO_TOOL_ALIASES): { readonly groups: string[]; readonly unmapped: string[] } {
  const groups = new Set<string>();
  const unmapped: string[] = [];
  for (const tool of tools) {
    if (tool === "*" || tool === "@builtin") {
      for (const group of ["read", "write", "shell", "web"]) groups.add(group);
      continue;
    }
    const mcp = /^@([A-Za-z0-9._-]+)(?:\/.*)?$/.exec(tool);
    if (mcp?.[1]) {
      groups.add(`mcp:${mcp[1]}`);
      continue;
    }
    if (WEB_TOOLS.has(tool)) {
      groups.add("web");
      continue;
    }
    const targets = isMermaideTool(tool) ? [tool] : (table[tool] ?? []);
    const mapped = targets.map((target) => (isMermaideTool(target) ? GROUP_OF[target] : undefined)).filter((group): group is AgentToolGroup => group !== undefined);
    if (mapped.length === 0) unmapped.push(tool);
    for (const group of mapped) groups.add(group);
  }
  const order = ["read", "write", "shell", "web"];
  return { groups: [...groups].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || (a < b ? -1 : a > b ? 1 : 0)), unmapped };
}
