// The AGENTS.md connector and chain (R4.4, design: "Steering and AGENTS.md"). Every AGENTS.md in
// the workspace becomes an `instructions` item with its folder; the steering engine (task 4.3)
// asks `agentsMdChain` which ones a turn includes: the root file always, and for each folder in
// the turn's file set the closest AGENTS.md above it. Nearer files come later in the chain, so
// they take precedence. For the user scope only `~/AGENTS.md` is read; the home folder isn't walked.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathBelow } from "@mermaide/policy";
import { itemId, type ConfigItem, type ConfigScope, type Connector, type ConnectorLoad, type ConnectorMode, type Unmapped } from "./model.ts";

export const AGENTS_MD = "AGENTS.md";
/** Folders never walked: dependencies, VCS data, and hidden folders (`.git`, `.mermaide`, …). */
const SKIPPED = new Set(["node_modules"]);
const MAX_DEPTH = 12;
const MAX_FOLDERS = 20_000;

export interface AgentsMdData {
  /** The folder, relative to the root with forward slashes; `""` for the root. */
  readonly dir: string;
  /** How many folders deep (0 for the root). */
  readonly depth: number;
}

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Folders with an AGENTS.md, relative, breadth first (so a capped walk keeps the nearer ones). */
function findAgentsMd(root: string): { readonly dirs: string[]; readonly truncated: boolean } {
  const dirs: string[] = [];
  const queue: { readonly dir: string; readonly depth: number }[] = [{ dir: "", depth: 0 }];
  let visited = 0;
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    if (++visited > MAX_FOLDERS) return { dirs, truncated: true };
    const full = path.join(root, ...next.dir.split("/").filter(Boolean));
    let entries;
    try {
      entries = readdirSync(full, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (entries.some((entry) => entry.name === AGENTS_MD && entry.isFile())) dirs.push(next.dir);
    if (next.depth >= MAX_DEPTH) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      queue.push({ dir: next.dir ? `${next.dir}/${entry.name}` : entry.name, depth: next.depth + 1 });
    }
  }
  return { dirs, truncated: false };
}

export class AgentsMdConnector implements Connector {
  readonly id = "agents-md" as const;
  readonly modes: readonly ConnectorMode[] = ["off", "read"];

  async detect(root: string, scope: ConfigScope = "workspace"): Promise<boolean> {
    // The home folder isn't walked: only `~/AGENTS.md` counts for the user.
    return isFile(path.join(root, AGENTS_MD)) || (scope === "workspace" && findAgentsMd(root).dirs.length > 0);
  }

  async load(root: string, scope: ConfigScope): Promise<ConnectorLoad> {
    const unmapped: Unmapped[] = [];
    if (scope === "user") {
      const file = path.join(root, AGENTS_MD);
      return { items: isFile(file) ? [{ kind: "instructions", id: itemId("instructions", `~/${AGENTS_MD}`), scope, source: { connector: this.id, path: file }, data: { dir: "", depth: 0 } satisfies AgentsMdData }] : [], unmapped };
    }
    const found = findAgentsMd(root);
    if (found.truncated) unmapped.push({ connector: this.id, path: root, reason: `the workspace has over ${MAX_FOLDERS} folders; AGENTS.md files past them aren't read` });
    const items: ConfigItem[] = found.dirs.map((dir) => ({
      kind: "instructions",
      id: itemId("instructions", dir ? `${dir}/${AGENTS_MD}` : AGENTS_MD),
      scope,
      source: { connector: this.id, path: path.join(root, ...dir.split("/").filter(Boolean), AGENTS_MD) },
      data: { dir, depth: dir ? dir.split("/").length : 0 } satisfies AgentsMdData,
    }));
    return { items, unmapped };
  }

  /** Only the root is watched for new files; edits inside AGENTS.md files don't change the items. */
  watchPaths(): readonly string[] {
    return [];
  }
}

const dataOf = (item: ConfigItem): AgentsMdData | undefined => {
  const data = item.data;
  return typeof data === "object" && data !== null && "dir" in data && typeof data.dir === "string" && "depth" in data && typeof data.depth === "number" ? { dir: data.dir, depth: data.depth } : undefined;
};

/** The folder of a workspace file, relative with forward slashes (`""` for the root); undefined outside the workspace. */
function folderOf(workspace: string, file: string): string | undefined {
  const relative = pathBelow(workspace, path.resolve(workspace, file));
  if (relative === undefined) return undefined;
  const dir = path.posix.dirname(relative);
  return dir === "." ? "" : dir;
}

/**
 * The AGENTS.md files a turn includes, farthest first: the user's `~/AGENTS.md`, the workspace
 * root's, then for each file in the turn's file set the closest AGENTS.md above its folder.
 * Later entries take precedence (the closest file wins). `items` are the config's effective
 * `agents-md` items.
 */
export function agentsMdChain(input: { readonly items: readonly ConfigItem[]; readonly workspace: string; readonly files: readonly string[] }): ConfigItem[] {
  const workspaceItems = new Map<string, ConfigItem>();
  const chain = new Map<string, ConfigItem>();
  const user = input.items.filter((item) => item.kind === "instructions" && item.source.connector === "agents-md" && item.scope === "user");
  for (const item of user) chain.set(`user:${item.id}`, item);
  for (const item of input.items) {
    const data = dataOf(item);
    if (item.kind === "instructions" && item.source.connector === "agents-md" && item.scope === "workspace" && data && !item.overriddenBy) workspaceItems.set(data.dir, item);
  }
  const root = workspaceItems.get("");
  const picked = new Set<string>(root ? [""] : []);
  for (const file of input.files) {
    let dir = folderOf(input.workspace, file);
    if (dir === undefined) continue;
    // Walk up to the closest folder with an AGENTS.md.
    for (;;) {
      if (workspaceItems.has(dir)) {
        picked.add(dir);
        break;
      }
      if (dir === "") break;
      const slash = dir.lastIndexOf("/");
      dir = slash < 0 ? "" : dir.slice(0, slash);
    }
  }
  const ordered = [...picked].sort((a, b) => {
    const depth = (dir: string) => (dir ? dir.split("/").length : 0);
    return depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
  });
  for (const dir of ordered) {
    const item = workspaceItems.get(dir);
    if (item) chain.set(`workspace:${dir}`, item);
  }
  return [...chain.values()];
}
