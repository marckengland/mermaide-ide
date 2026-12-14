import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { sha256, type BaseStore } from "./lock.ts";
import type { ConfigItem, ConfigProblem, ConfigScope } from "./model.ts";
import type { LoadedFile } from "./mermaide.ts";
import { parsePearlBundle } from "./pearl-bundle.ts";
import { frozenBytes, snapshotFiles } from "./safety-files.ts";

/** Discovery interprets bounded original files. It never registers or starts MCP servers. */
export function discoverPearls(input: { readonly root: string; readonly scope: ConfigScope; readonly workspace?: string; readonly readAccess?: (file: string) => { readonly allowed: boolean } }): { items: ConfigItem[]; problems: ConfigProblem[]; files: LoadedFile[] } {
  const items: ConfigItem[] = [], problems: ConfigProblem[] = [], files: LoadedFile[] = [];
  const directory = path.join(input.root, "pearls");
  let entries: string[];
  try { if (lstatSync(directory).isSymbolicLink()) throw new Error("Pearl directories cannot be links."); entries = readdirSync(directory).sort(); } catch { return { items, problems, files }; }
  for (const name of entries) {
    const root = path.join(directory, name);
    try {
      const stat = lstatSync(root); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Pearl roots must be regular directories without links.");
      const contents = new Map<string, Buffer>();
      const base: BaseStore = { dir: undefined, put: content => { const hash = sha256(content); contents.set(hash, content); return hash; }, get: hash => hash === undefined ? undefined : contents.get(hash) };
      const snapshot = snapshotFiles({ root, roots: [input.root], base, ...(input.readAccess ? { readAccess: input.readAccess } : {}) });
      const dataRoot = path.join(input.root, "data/pearls", name);
      const bundle = parsePearlBundle(frozenBytes(snapshot, base), { root: snapshot.root, dataRoot, workspace: input.workspace ?? path.dirname(input.root) });
      const manifest = path.join(root, bundle.manifestPath);
      items.push({ kind: "pearl", id: `pearl:${name}`, scope: input.scope, source: { connector: "mermaide", path: manifest }, data: bundle });
      files.push({ path: manifest, schema: "pearl", valid: true });
      const env = bundle.format === "claude" ? { CLAUDE_PLUGIN_ROOT: snapshot.root, CLAUDE_PLUGIN_DATA: dataRoot, CLAUDE_PROJECT_DIR: input.workspace ?? path.dirname(input.root) } : {};
      for (const kind of ["skill", "steering", "hook"] as const) for (const resource of kind === "skill" ? bundle.skills : kind === "steering" ? bundle.steering : bundle.hooks) {
        items.push({ kind, id: `${kind}:${resource.name}`, scope: input.scope, source: { connector: "mermaide", path: path.join(root, resource.path) }, data: resource.data, pearl: { root: snapshot.root, dataRoot, manifest, env, literalConfig: bundle.format !== "mermaide" } });
        if (!files.some(file => file.path === path.join(root, resource.path))) files.push({ path: path.join(root, resource.path), schema: kind === "hook" ? "hooks" : kind, valid: true });
      }
      for (const finding of bundle.findings) problems.push({ file: path.join(root, finding.file), path: "", message: finding.message, scope: input.scope, connector: "mermaide" });
    } catch (error) { problems.push({ file: root, path: "", message: error instanceof Error ? error.message : "Pearl discovery failed.", scope: input.scope, connector: "mermaide" }); }
  }
  return { items, problems, files };
}
