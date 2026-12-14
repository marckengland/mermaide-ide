import type { ArchiveManifest } from "./archive-format.ts";

const namespaces = new Set(["workspaces", "snapshot", "tool-output", "specs", "graph", "worktrees"]);
export function mappedWorkspacePath(path: string, mappings: Readonly<Record<string, string>>): string {
  const parts = path.split("/");
  if (namespaces.has(parts[0]!) && Object.hasOwn(mappings, parts[1] ?? "")) parts[1] = mappings[parts[1]!]!;
  return parts.join("/");
}
export function validateWorkspaceMap(manifest: ArchiveManifest, raw: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> {
  const present = new Set(manifest.files.filter(file => file.root === "data").map(file => file.path.split("/")).filter(parts => namespaces.has(parts[0]!) && /^[0-9a-f]{32}$/.test(parts[1] ?? "")).map(parts => parts[1]!));
  const destinations = new Set<string>();
  for (const [source, destination] of Object.entries(raw)) {
    if (!/^[0-9a-f]{32}$/.test(source) || !/^[0-9a-f]{32}$/.test(destination)) throw new Error("Workspace mappings require canonical namespace identities");
    if (!present.has(source)) throw new Error("The mapped source workspace is not present in this archive");
    if (destinations.has(destination) || destination !== source && present.has(destination)) throw new Error("Workspace mapping would merge archived namespaces");
    destinations.add(destination);
  }
  return { ...raw };
}
