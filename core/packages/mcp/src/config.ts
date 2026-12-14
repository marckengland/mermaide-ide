// MCP server entries (R6.1, R6.2, R6.7; design: "MCP"). The config compiler merges
// `settings/mcp.json` per server name (workspace over user, `.mermaide/` over connectors such as
// Kiro's `.kiro/settings/mcp.json`) and keeps each winner's provenance. Here each winner becomes a
// `ServerSpec`: a stdio command or a Streamable HTTP URL, with its `disabled`, `autoApprove`,
// and sandbox settings. The schema (`schemas/v1/mcp.schema.json`) was checked when the file
// loaded; this parse only narrows the shape and reports what it can't use.
import type { ConfigSource, ConfigScope, McpServer } from "@mermaide/config";
import { z } from "zod";

const Entry = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    disabled: z.boolean().optional(),
    autoApprove: z.array(z.string().min(1)).optional(),
    sandbox: z.boolean().optional(),
    sandboxAllowHosts: z.array(z.string()).optional(),
  })
  .loose();

export interface StdioTransportSpec {
  readonly kind: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  /** Values may hold `$env:NAME` references, resolved right before the process starts. */
  readonly env: Readonly<Record<string, string>>;
  /** Run inside the OS sandbox with the policy's profile. */
  readonly sandbox: boolean;
  /** Hosts the sandboxed server may reach through the egress proxy. */
  readonly sandboxAllowHosts: readonly string[];
}

export interface HttpTransportSpec {
  readonly kind: "http";
  readonly url: URL;
  /** Values may hold `$env:NAME` references, resolved at each connect. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface ServerSpec {
  readonly cwd?: string;
  readonly literalConfig?: boolean;
  readonly ownerAgent?: string;
  readonly ownerIdentity?: string;
  readonly name: string;
  readonly scope: ConfigScope;
  readonly source: ConfigSource;
  /** Sources of same-named servers this one overrides. */
  readonly overridden: readonly ConfigSource[];
  /** `disabled: true` in the file. The manager's enable and disable override it until the entry changes. */
  readonly disabled: boolean;
  /** Tool names (wildcards allowed) that run without asking; deny rules and floors still apply (R6.7). */
  readonly autoApprove: readonly string[];
  readonly transport: StdioTransportSpec | HttpTransportSpec;
  /** How the server is reached: a change means it reconnects (`disabled` and `autoApprove` apply without one). */
  readonly fingerprint: string;
}

export interface ServerProblem {
  readonly name: string;
  readonly source: ConfigSource;
  readonly message: string;
}

/** Server names as the schema allows them; they also name tools (`mcp:<server>.<tool>`) and keychain entries. */
export const SERVER_NAME = /^[A-Za-z0-9._-]+$/;

export function parseServers(servers: readonly McpServer[]): { readonly specs: readonly ServerSpec[]; readonly problems: readonly ServerProblem[] } {
  const specs: ServerSpec[] = [];
  const problems: ServerProblem[] = [];
  for (const server of servers) {
    const problem = (message: string) => problems.push({ name: server.name, source: server.source, message });
    if (!SERVER_NAME.test(server.name)) {
      problem(`the server name ${JSON.stringify(server.name)} may only use letters, digits, ".", "_", and "-"`);
      continue;
    }
    const parsed = Entry.safeParse(server.config);
    if (!parsed.success) {
      problem(parsed.error.issues.map((issue) => `${issue.path.join(".") || "entry"}: ${issue.message}`).join("; "));
      continue;
    }
    const entry = parsed.data;
    let transport: StdioTransportSpec | HttpTransportSpec;
    if (entry.command !== undefined && entry.url === undefined) {
      transport = { kind: "stdio", command: entry.command, args: entry.args ?? [], env: entry.env ?? {}, sandbox: entry.sandbox === true, sandboxAllowHosts: entry.sandboxAllowHosts ?? [] };
    } else if (entry.url !== undefined && entry.command === undefined) {
      let url: URL;
      try {
        url = new URL(entry.url);
      } catch {
        problem(`url ${JSON.stringify(entry.url)} isn't a URL`);
        continue;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        problem(`url must be http or https, not ${url.protocol}`);
        continue;
      }
      transport = { kind: "http", url, headers: entry.headers ?? {} };
    } else {
      problem("an MCP server needs exactly one of command and url");
      continue;
    }
    specs.push({
      name: server.name,
      ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
      ...(server.literalConfig === undefined ? {} : { literalConfig: server.literalConfig }),
      ...(server.ownerAgent ? { ownerAgent: server.ownerAgent } : {}),
      ...(server.ownerIdentity ? { ownerIdentity: server.ownerIdentity } : {}),
      scope: server.scope,
      source: server.source,
      overridden: server.overridden,
      disabled: entry.disabled === true,
      autoApprove: [...new Set(entry.autoApprove ?? [])],
      transport,
      fingerprint: JSON.stringify({ cwd: server.cwd, literalConfig: server.literalConfig, ownerAgent: server.ownerAgent, ownerIdentity: server.ownerIdentity, ...transport, url: transport.kind === "http" ? transport.url.href : undefined }),
    });
  }
  return { specs, problems };
}
