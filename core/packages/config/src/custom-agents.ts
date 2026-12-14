import path from "node:path";
import type { McpServer } from "./compile.ts";
import type { ConfigItem, ConfigProblem } from "./model.ts";
import type { SafetyGate } from "./safety.ts";
import { checkData, parseConfig, splitFrontMatter } from "./validate.ts";

export interface CustomAgent {
  readonly name: string;
  readonly description: string;
  readonly system: string;
  readonly tools: readonly string[];
  readonly role?: string;
  readonly model?: string | null;
  readonly permissions: readonly unknown[];
  readonly source: ConfigItem;
  readonly inlineServers: Readonly<Record<string, string>>;
  readonly identity: string;
}

/** Compile only exact reviewed Markdown bytes, independently of mutable loader caches. */
export function compileCustomAgents(input: { items: readonly ConfigItem[]; safety: SafetyGate; reservedNames?: readonly string[]; globalServerNames?: readonly string[] }): { agents: CustomAgent[]; mcpServers: McpServer[]; problems: ConfigProblem[] } {
  const agents: CustomAgent[] = [], mcpServers: McpServer[] = [], problems: ConfigProblem[] = [];
  const names = new Set<string>();
  for (const item of input.items.filter(item => item.kind === "agent")) {
    const report = (message: string) => problems.push({ file: item.source.path, path: "", message, scope: item.scope, connector: item.source.connector });
    try {
      const text = input.safety.approvedText(item);
      if (text === undefined) throw new Error("The agent source awaits exact-content review.");
      if (path.extname(item.source.path) !== ".md") throw new Error("Custom runtime agents require Markdown front matter and a system prompt body.");
      const normalized = text.replace(/^\uFEFF/, "");
      const raw: unknown = parseConfig(normalized, { schema: "agent", source: "front-matter", frontMatterRequired: true });
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Agent front matter must be an object.");
      const data = { ...raw } as Record<string, unknown>;
      // Imported Markdown uses its connector-normalized name and known tool aliases.
      if (item.source.connector !== "mermaide") {
        data.name = item.id.replace(/^agent:/, "");
        const aliases: Record<string, string> = { Read: "read", Grep: "read", Glob: "read", LS: "read", Write: "write", Edit: "write", Bash: "shell", read: "read", grep: "read", glob: "read", ls: "read", write: "write", edit: "write", shell: "shell", web: "web" };
        if (typeof data.tools === "string" || Array.isArray(data.tools)) {
          const tools = typeof data.tools === "string" ? data.tools.split(/[\s,]+/).filter(Boolean) : data.tools;
          data.tools = [...new Set(tools.map(tool => typeof tool === "string" ? aliases[tool] ?? tool : tool))];
        }
      }
      const checked = checkData("agent", data);
      if (!checked.ok) throw new Error(checked.issues.map(issue => `${issue.path}: ${issue.message}`).join("; "));
      const name = data.name as string;
      if (item.id !== `agent:${name}`) throw new Error("The agent name must match its Markdown file name.");
      if (input.reservedNames?.includes(name)) throw new Error(`The built-in agent name ${name} is reserved; its existing role metadata still applies.`);
      if (names.has(name)) throw new Error(`Ambiguous custom agent name ${name}.`);
      const body = splitFrontMatter(normalized).body.trim();
      if (!body) throw new Error("The agent system prompt body cannot be empty.");
      const inline = (data.mcpServers ?? {}) as Record<string, unknown>;
      const inlineServers = Object.fromEntries(Object.keys(inline).map(server => [server, `agent--${name}--${server}`]));
      if (Object.values(inlineServers).some(server => input.globalServerNames?.includes(server))) throw new Error("An inline agent server conflicts with a global server name.");
      const identity = input.safety.approvedHash(item);
      if (!identity) throw new Error("The agent source changed during compilation; review it again.");
      names.add(name);
      agents.push({ name, identity, description: data.description as string, system: body, tools: (data.tools ?? ["read"]) as string[], ...(typeof data.role === "string" ? { role: data.role } : {}), ...(data.model === null || typeof data.model === "string" ? { model: data.model } : {}), permissions: (data.permissions ?? []) as unknown[], source: item, inlineServers });
      for (const [server, config] of Object.entries(inline)) mcpServers.push({ name: inlineServers[server]!, ownerAgent: name, ownerIdentity: identity, scope: item.scope, source: item.source, config, overridden: [] });
    } catch (error) { report(error instanceof Error ? error.message : "The custom agent could not be compiled."); }
  }
  return { agents, mcpServers, problems };
}
