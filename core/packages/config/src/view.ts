// What `GET /mermaide/v1/config/effective` and `GET /mermaide/v1/config/unmapped` return (R32.5,
// R32.6): the whole resolved graph with provenance. MCP servers' `env` and `headers` values are
// masked unless they're `$env:` references (R10.9), since a literal value there is likely a
// credential; the file on disk keeps it.
import path from "node:path";
import { isSubpath } from "@mermaide/policy";
import type { ConfigItem, Connector, ConnectorMode } from "./model.ts";
import type { ConflictChoice, ConflictView, ImportResult } from "./modes.ts";
import type { ConfigService, ConfigSnapshot } from "./service.ts";

export const MASKED = "[redacted]";
const hasReference = (value: string): boolean => /\$env:[A-Za-z_]/.test(value);

/** An MCP server entry with literal `env` and `headers` values masked. */
export function maskMcpSecrets(config: unknown): unknown {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return config;
  const masked: Record<string, unknown> = { ...config };
  for (const field of ["env", "headers"]) {
    const values = masked[field];
    if (typeof values !== "object" || values === null || Array.isArray(values)) continue;
    masked[field] = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === "string" && hasReference(value) ? value : MASKED]));
  }
  return masked;
}

const viewItem = (item: ConfigItem): ConfigItem => (item.kind === "mcp" ? { ...item, data: maskMcpSecrets(item.data) } : item);

export function effectiveView(snapshot: ConfigSnapshot) {
  return {
    compiledAt: snapshot.compiledAt,
    roots: snapshot.roots.map((root) => ({ ...root })),
    priority: [...snapshot.priority],
    connectors: snapshot.connectors.map((state) => ({ ...state })),
    items: snapshot.items.map(viewItem),
    mcpServers: snapshot.mcpServers.map((server) => ({ ...server, config: maskMcpSecrets(server.config), overridden: server.overridden.map((source) => ({ ...source })) })),
    permissions: snapshot.permissionLayers.map((layer) => ({ scope: layer.source, connector: layer.origin, file: layer.file, broken: "error" in layer ? layer.error : null })),
    files: snapshot.files.map((file) => ({ ...file })),
    problems: [...snapshot.problems],
  };
}

export const unmappedView = (snapshot: ConfigSnapshot) => ({ unmapped: [...snapshot.unmapped] });

/** Whether a path is inside a folder (or is it). */
const inside = (file: string, dir: string): boolean => isSubpath(dir, file);

/** What the Connectors settings show (`GET /mermaide/v1/connectors`): per connector, its modes and each scope's state, counts, and unmapped entries. */
export function connectorListView(snapshot: ConfigSnapshot, connectors: readonly Connector[]) {
  const roots = snapshot.connectors.map((state) => state.root);
  /** Unmapped entries carry no scope: the deepest root that holds the path owns it (the workspace is often inside the home folder). */
  const owner = (file: string): string | undefined => roots.filter((root) => inside(file, root)).sort((a, b) => b.length - a.length)[0];
  return {
    priority: [...snapshot.priority],
    conflicts: snapshot.conflicts.length,
    connectors: connectors.map((connector) => {
      const states = snapshot.connectors.filter((state) => state.id === connector.id);
      return {
        id: connector.id,
        modes: [...connector.modes],
        mode: states.find((state) => state.scope === "workspace")?.mode ?? "off",
        conflicts: snapshot.conflicts.filter((conflict) => conflict.connector === connector.id).length,
        scopes: states.map((state) => {
          const items = snapshot.items.filter((item) => item.source.connector === connector.id && item.scope === state.scope);
          return {
            ...state,
            items: items.length,
            overridden: items.filter((item) => item.overriddenBy !== undefined).length,
            problems: snapshot.problems.filter((problem) => problem.connector === connector.id && problem.scope === state.scope).length,
            unmapped: snapshot.unmapped.filter((entry) => entry.connector === connector.id && owner(entry.path) === state.root).map((entry) => ({ ...entry })),
          };
        }),
      };
    }),
  };
}

const importView = (imported: ImportResult) => ({ connector: imported.connector, copied: imported.copied.map((file) => ({ ...file })), unchanged: imported.unchanged.map((file) => ({ ...file })), skipped: imported.skipped.map((file) => ({ ...file })) });

const conflictList = (conflicts: readonly ConflictView[]) => ({ conflicts: conflicts.map((conflict) => ({ ...conflict, diff: { ...conflict.diff, chunks: [...conflict.diff.chunks] } })) });

/** The config service as the server's connectors port. */
export function connectorsPort(service: ConfigService) {
  const list = (snapshot: ConfigSnapshot) => connectorListView(snapshot, service.connectors);
  return {
    list: async () => list(await service.compile()),
    setMode: async (id: string, mode: ConnectorMode) => {
      const { snapshot, imported } = await service.setMode(id, mode);
      return { connectors: list(snapshot), imported: imported ? importView(imported) : null };
    },
    importOnce: async (id: string) => {
      const { snapshot, imported } = await service.importConnector(id);
      return { connectors: list(snapshot), imported: importView(imported) };
    },
    conflicts: async () => conflictList(await service.conflicts()),
    resolve: async (request: { readonly id: string } & ConflictChoice) => {
      await service.resolve(request.id, request.take === "merged" ? { take: "merged", content: request.content } : { take: request.take });
      return conflictList(await service.conflicts());
    },
  };
}
