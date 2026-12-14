// File exclusion for references (R38; design: "Attachments and `#Folder` expansion"). The Core's
// Exclusion service decides (`POST /mermaide/v1/exclusion/check`): an excluded file
// (`.mermaideignore`, `~/.mermaide/.mermaideignore`, connector exclusion files) is never attached,
// and `#Folder` leaves out excluded and `.gitignore`d entries. When the Core can't answer, nothing
// is attached: the check fails closed. No `vscode` import, so it runs in plain Node tests.
import { ExclusionCheckResult } from "@mermaide/protocol";
import type { CoreCall } from "./store.ts";

export interface PathStatus {
  /** Why the path may never be attached ("excluded by .mermaideignore"), or null. */
  readonly excluded: string | null;
  /** Whether `#Folder` leaves it out: excluded, or matched by `.gitignore`. */
  readonly ignored: boolean;
}

/** The route's limit per request. */
const BATCH = 2000;

export class ExclusionCheckError extends Error {}

/** Check absolute paths with the Core, in order. Throws `ExclusionCheckError` when the Core can't answer. */
export async function checkExclusion(call: CoreCall, paths: readonly string[]): Promise<PathStatus[]> {
  const out: PathStatus[] = [];
  for (let start = 0; start < paths.length; start += BATCH) {
    const batch = paths.slice(start, start + BATCH);
    const result = await call("checkExclusion", { body: { paths: batch } });
    if (!result.ok) throw new ExclusionCheckError(result.error.message);
    const parsed = ExclusionCheckResult.safeParse(result.value);
    if (!parsed.success || parsed.data.results.length !== batch.length) throw new ExclusionCheckError("unexpected response");
    out.push(...parsed.data.results.map(({ excluded, ignored }) => ({ excluded, ignored })));
  }
  return out;
}

export interface FolderEntry {
  readonly name: string;
  readonly directory: boolean;
}

export interface FolderListing {
  readonly lines: string[];
  readonly truncated: boolean;
  /** Entries left out because they're excluded or ignored. */
  readonly left: number;
}

/**
 * A `#Folder` tree: each folder's entries, folders first, indented, without the entries the Core
 * says are ignored or excluded (they aren't walked into either). `skipped` folders are listed but
 * not walked into.
 */
export async function listFolder(input: {
  readonly call: CoreCall;
  /** The folder, absolute. */
  readonly root: string;
  /** Its first line ("src/"). */
  readonly heading: string;
  readonly readDirectory: (absolute: string) => Promise<readonly FolderEntry[]>;
  readonly join: (parent: string, name: string) => string;
  readonly maxEntries: number;
  readonly maxDepth: number;
  readonly skipped: ReadonlySet<string>;
}): Promise<FolderListing> {
  const lines: string[] = [input.heading];
  let truncated = false;
  let left = 0;
  const walk = async (folder: string, depth: number, indent: string): Promise<void> => {
    const entries = [...(await input.readDirectory(folder))].sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    const statuses = await checkExclusion(
      input.call,
      entries.map((entry) => input.join(folder, entry.name)),
    );
    for (const [index, entry] of entries.entries()) {
      if (lines.length > input.maxEntries) {
        truncated = true;
        return;
      }
      if (statuses[index]?.ignored !== false) {
        left += 1;
        continue;
      }
      lines.push(`${indent}${entry.name}${entry.directory ? "/" : ""}`);
      if (entry.directory && !input.skipped.has(entry.name) && depth < input.maxDepth) await walk(input.join(folder, entry.name), depth + 1, `${indent}  `);
    }
  };
  await walk(input.root, 1, "  ");
  return { lines, truncated, left };
}
