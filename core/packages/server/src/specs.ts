// Read-only access to the workspace's spec folders, for `#Spec` references (R2.6). The spec
// state machine is @mermaide/specs (task 5.3, behind SpecsPort); this only lists folders
// and reads their Markdown documents, and never follows a path out of the workspace.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, isSubpath } from "@mermaide/policy";
import { err, MAX_REFERENCE_CHARS, ok, SpecIdSchema, type Result, type SpecContent, type SpecSummary } from "@mermaide/protocol";
import type { EngineError } from "@mermaide/engine";

const ROOTS = [".mermaide/specs", ".kiro/specs"] as const;
type Root = (typeof ROOTS)[number];
const DOCUMENTS = ["requirements.md", "bugfix.md", "plan.md", "design.md", "tasks.md"] as const;
type DocumentName = (typeof DOCUMENTS)[number];

/** `path`'s canonical form if it exists and lands inside `workspace` (both canonicalized), else undefined. */
function inside(workspace: string, path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const real = canonicalPath(path);
  return isSubpath(canonicalPath(workspace), real) ? real : undefined;
}

/** A regular file inside `workspace`, not a symlink out of it. */
function readableFile(workspace: string, path: string): string | undefined {
  const real = inside(workspace, path);
  if (!real) return undefined;
  return lstatSync(real).isFile() ? real : undefined;
}

export function listSpecs(workspace: string): SpecSummary[] {
  const specs: SpecSummary[] = [];
  for (const root of ROOTS) {
    const folder = inside(workspace, join(workspace, root));
    if (!folder) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SpecIdSchema.safeParse(entry.name).success) continue;
      const files = DOCUMENTS.filter((name) => readableFile(workspace, join(folder, entry.name, name)) !== undefined);
      if (files.length > 0) specs.push({ id: entry.name, root, files });
    }
  }
  return specs.sort((a, b) => a.id.localeCompare(b.id) || a.root.localeCompare(b.root));
}

/**
 * A spec's documents, requirements (or bugfix) first, then design, then tasks. The total is
 * cut to what one reference may hold, and `truncated` says so.
 */
export function readSpec(workspace: string, id: string, root: Root | undefined): Result<SpecContent, EngineError> {
  if (!SpecIdSchema.safeParse(id).success) return err({ kind: "not_found", message: `No spec ${id}` });
  for (const candidate of root ? [root] : ROOTS) {
    const folder = inside(workspace, join(workspace, candidate, id));
    if (!folder) continue;
    const files: { name: DocumentName; text: string }[] = [];
    let budget = MAX_REFERENCE_CHARS;
    let truncated = false;
    for (const name of DOCUMENTS) {
      const file = readableFile(workspace, join(folder, name));
      if (!file) continue;
      const text = readFileSync(file, "utf8");
      if (text.length > budget) truncated = true;
      files.push({ name, text: text.slice(0, budget) });
      budget = Math.max(0, budget - text.length);
    }
    if (files.length > 0) return ok({ id, root: candidate, files, truncated });
  }
  return err({ kind: "not_found", message: `No spec ${id}` });
}
