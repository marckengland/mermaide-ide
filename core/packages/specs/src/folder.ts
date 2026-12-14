// A spec folder as the spec engine reads it: `.mermaide/specs/<name>/` or a connector's folder
// read in place (`.kiro/specs/<name>/`). The config compiler lists spec folders as `spec` items
// (`{ name, files, spec? }`, source.path = the folder); the phase machine (5.3), the task runner
// (5.5), and the Specs UI (5.7) read the folder's task tree and state through here.
import { existsSync } from "node:fs";
import path from "node:path";
import type { ConfigItem } from "@mermaide/config";
import { readSpecState, SPEC_DOCUMENTS, type SpecDocument, type SpecStateRead } from "./spec-state.ts";
import { readTasksFile, type TasksRead } from "./tasks-file.ts";

/** Where a spec folder's files are. */
export function specPaths(dir: string): { readonly state: string; readonly tasks: string; readonly documents: Readonly<Record<SpecDocument, string>> } {
  const file = (document: SpecDocument) => path.join(dir, `${document}.md`);
  const documents = { requirements: file("requirements"), bugfix: file("bugfix"), plan: file("plan"), design: file("design"), tasks: file("tasks") } satisfies Record<SpecDocument, string>;
  return { state: path.join(dir, "spec.json"), tasks: documents.tasks, documents };
}

export interface SpecFolder {
  readonly dir: string;
  readonly name: string;
  /** The documents present (`requirements`, `design`, `tasks`, …). */
  readonly documents: readonly SpecDocument[];
  /** undefined when there's no spec.json (a Kiro spec read in place has none). */
  readonly state: SpecStateRead | undefined;
  /** undefined when there's no tasks.md yet. */
  readonly tasks: TasksRead | undefined;
}

/** Read a spec folder's state and task tree. */
export function readSpecFolder(dir: string): SpecFolder {
  const paths = specPaths(dir);
  const documents = SPEC_DOCUMENTS.filter((document) => existsSync(paths.documents[document]));
  return {
    dir,
    name: path.basename(dir),
    documents,
    state: existsSync(paths.state) ? readSpecState(paths.state) : undefined,
    tasks: existsSync(paths.tasks) ? readTasksFile(paths.tasks) : undefined,
  };
}

/** Read the folder of a compiled `spec` config item; undefined for any other kind. */
export function readSpecItem(item: ConfigItem): SpecFolder | undefined {
  return item.kind === "spec" ? readSpecFolder(item.source.path) : undefined;
}
