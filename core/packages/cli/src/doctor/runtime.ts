import { createHash } from "node:crypto";
import { DoctorReport, type DoctorOutcome, type Result } from "@mermaide/protocol";
import type { ProviderCheck, ProviderEntry } from "@mermaide/providers";
import { DoctorRegistry } from "./registry.ts";

export interface DoctorConfiguration {
  readonly connectors: readonly { id: string; problems: number; active?: boolean }[];
  readonly hooks: { problems: number; count: number };
  readonly mcp: readonly { name: string; state: string }[];
  readonly kinds: Readonly<Record<string, number>>;
}
export interface DoctorRuntimeOptions {
  readonly providers: {
    list(): Promise<Result<readonly Pick<ProviderEntry, "id" | "credential" | "local">[], unknown>>;
    check(id: string, options: { signal: AbortSignal; maxBytes: number }): Promise<Result<ProviderCheck, unknown>>;
  };
  readonly audit?: (signal:AbortSignal) => import("@mermaide/protocol").AuditHealth;
  readonly keychain: () => Promise<boolean>;
  readonly sandbox: () => boolean;
  readonly graph: () => "unavailable" | "healthy" | "failed";
  readonly configuration: () => DoctorConfiguration;
  readonly clean: (text: string) => string;
  readonly nodeVersion: string;
  readonly coreVersion: string;
  readonly protocolVersion: number;
  readonly expectedProtocol: number;
}
const result = (status: DoctorOutcome["status"], code: DoctorOutcome["code"]): DoctorOutcome => ({ status, code });
const identity = (category: string, name: string) => category + "." + createHash("sha256").update(name).digest("hex").slice(0, 24);

export function createDoctorRuntime(options: DoctorRuntimeOptions) {
  return {
    configuration: options.configuration,
    async run(signal?: AbortSignal): Promise<DoctorReport> {
      const initial = new DoctorRegistry(); let providers: readonly Pick<ProviderEntry, "id" | "credential" | "local">[] = [];
      initial.register({ id: "providers", category: "provider", label: "Provider inventory", fix: "Check keychain access and provider settings.", run: async () => {
        const listed = await options.providers.list(); if (!listed.ok) return result("fail", "denied"); providers = listed.value; return result("pass", "ok");
      } });
      initial.register({ id: "keychain", category: "keychain", label: "Keychain read access", fix: "Unlock the system keychain and review its access permission. Memory storage only verifies the test backend.", run: async () => await options.keychain() ? result("pass", "ok") : result("fail", "denied") });
      initial.register({ id: "sandbox", category: "sandbox", label: "OS sandbox availability", fix: "Install or enable the platform sandbox. Do not bypass permission checks.", run: async () => options.sandbox() ? result("pass", "ok") : result("warn", "unavailable") });
      initial.register({ id: "graph", category: "graph", label: "mermaide-graph health", fix: "Install the reviewed mermaide-graph component after task 9.1 is complete.", run: async () => { const state = options.graph(); return state === "healthy" ? result("pass", "ok") : result(state === "failed" ? "fail" : "warn", state === "failed" ? "unreachable" : "unavailable"); } });
      initial.register({ id: "version", category: "version", label: "Core, Node and protocol compatibility", fix: "Use the matching bundled Core, Node 24 and protocol version. Review configuration schema errors separately.", run: async () => /^24\./.test(options.nodeVersion) && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(options.coreVersion) && options.protocolVersion === options.expectedProtocol ? result("pass", "ok") : result("fail", "incompatible") });
      if(options.audit) initial.register({id:"audit.integrity",category:"audit",label:"Action audit chain",fix:"Inspect Audit Log. Retry when writers finish; queued observations flush before the next audited action. Retain actions.jsonl and actions.db together. For damage, restore a verified pair with Cores stopped and restart.",run:async signal=>{const health=options.audit!(signal);return health.complete&&health.state==="healthy"?result("pass","ok"):health.state==="limited"||health.state==="busy"?result("warn","timeout"):health.state==="absent"?result("warn","not_configured"):result("fail",health.state==="invalid"?"invalid":"unavailable");}});
      const first = await initial.run(signal), registry = new DoctorRegistry();
      for (const provider of providers.slice(0, 48)) registry.register({ id: identity("provider", provider.id), category: "provider", label: options.clean("Provider: " + provider.id).slice(0, 160), fix: "Review this provider's configured credentials and API address in Mermaide Settings. Re-run Doctor after fixing reachability.", run: async checkSignal => {
        if (provider.credential === "missing") return result("warn", "not_configured");
        const checked = await options.providers.check(provider.id, { signal: checkSignal, maxBytes: 1024 * 1024 });
        if (!checked.ok) return result("fail", "denied"); if (checked.value.status === "ok") return result("pass", "ok");
        const reason = checked.value.reason;
        return reason === "unauthorized" ? result("fail", "denied") : reason === "no_key" ? result("warn", "not_configured") : reason === "unsupported" ? result("warn", "unsupported") : reason === "bad_response" ? result("fail", "invalid") : result("warn", "unreachable");
      } });
      if (providers.length > 48) registry.register({ id: "provider.limit", category: "provider", label: "Provider check limit", fix: "Check additional providers individually in Settings.", run: async () => result("warn", "unsupported") });
      let config: DoctorConfiguration | undefined;
      try { config = options.configuration(); } catch { /* Report absent configuration through an ordinary diagnostic. */ }
      if (!config) registry.register({ id: "configuration", category: "connector", label: "Effective configuration", fix: "Review configuration errors and restart Core.", run: async () => result("fail", "unavailable") });
      else {
        for (const connector of config.connectors.slice(0, 32)) registry.register({ id: identity("connector", connector.id), category: "connector", label: options.clean("Connector: " + connector.id).slice(0, 160), fix: "Open Mermaide Connectors and fix its reported parse or schema errors. Disabled connectors are not parsed.", run: async () => connector.problems ? result("fail", "invalid") : connector.active === false ? result("warn", "disabled") : result("pass", "ok") });
        if (!config.connectors.length) registry.register({ id: "connectors", category: "connector", label: "Connectors", fix: "Configure a connector only if you need it.", run: async () => result("warn", "not_configured") });
        registry.register({ id: "hooks", category: "hook", label: "Hook schemas", fix: "Open Mermaide Hooks and fix invalid hook definitions. Doctor never runs a hook.", run: async () => config!.hooks.problems ? result("fail", "invalid") : result("pass", "ok") });
        for (const server of config.mcp.slice(0, 32)) registry.register({ id: identity("mcp", server.name), category: "mcp", label: options.clean("MCP: " + server.name).slice(0, 160), fix: server.state === "not_running" ? "Open the regular workspace Core to inspect this server. Standalone Doctor does not start MCP commands." : "Open Mermaide MCP to inspect configuration, sign in or explicitly reconnect. Doctor does not enable a server.", run: async () => server.state === "connected" ? result("pass", "ok") : server.state === "disabled" ? result("warn", "disabled") : server.state === "needs_auth" ? result("warn", "denied") : server.state === "not_running" ? result("warn", "unavailable") : result(server.state === "failed" ? "fail" : "warn", "unreachable") });
        if (!config.mcp.length) registry.register({ id: "mcp", category: "mcp", label: "MCP servers", fix: "Configure an MCP server only if you need it.", run: async () => result("warn", "not_configured") });
        if (config.connectors.length > 32 || config.mcp.length > 32) registry.register({ id: "configuration.limit", category: "connector", label: "Configuration check limit", fix: "Review additional connector and MCP entries in their dedicated views.", run: async () => result("warn", "unsupported") });
      }
      const second = await registry.run(signal);
      return DoctorReport.parse({ version: 1, at: second.at, complete: first.complete && second.complete && providers.length <= 48 && (config?.connectors.length ?? 0) <= 32 && (config?.mcp.length ?? 0) <= 32, checks: [...first.checks.filter(check => check.id !== "providers" || check.status !== "pass"), ...second.checks] });
    },
  };
}
