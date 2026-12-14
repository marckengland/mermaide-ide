// One hook entry as written in a v1 hook file, and the check every write goes through: the entry
// inside `{ version: "v1", hooks: [entry] }` against `schemas/v1/hooks.schema.json`, plus a
// matcher that compiles as a regular expression (the schema can't say that).
import { schemaIssues } from "@mermaide/config";

/** A v1 hook entry, as written in a hook file. */
export interface HookEntryJson {
  readonly name: string;
  readonly description?: string;
  readonly trigger: string;
  readonly matcher?: string;
  readonly enabled?: boolean;
  readonly action: { readonly type: "command"; readonly command: string; readonly timeout?: number } | { readonly type: "agent"; readonly prompt: string };
}

export interface EntryIssue {
  /** A JSON pointer into the entry (`/action/command`), `""` for the entry itself. */
  readonly path: string;
  readonly message: string;
}

/** Schema problems of one entry, with paths relative to it. Empty when it can be written. */
export function hookEntryIssues(entry: unknown): EntryIssue[] {
  const issues = schemaIssues("hooks", { version: "v1", hooks: [entry] }).map((issue) => ({ path: issue.path.replace(/^\/hooks\/0/, ""), message: issue.message }));
  if (issues.length === 0 && typeof entry === "object" && entry !== null && "matcher" in entry && typeof entry.matcher === "string") {
    try {
      new RegExp(entry.matcher);
    } catch (error) {
      issues.push({ path: "/matcher", message: `isn't a regular expression: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return issues;
}

/** Whether a value is a hook entry that can be written (the schema and a compiling matcher). */
export function isHookEntry(entry: unknown): entry is HookEntryJson {
  return hookEntryIssues(entry).length === 0;
}

export const describeIssues = (issues: readonly EntryIssue[]): string => issues.map((issue) => `${issue.path || "the hook"} ${issue.message}`).join("; ");
