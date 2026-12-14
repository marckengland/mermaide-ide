// Project commands for the starter quality gates (R5.8; design: "Project commands
// (`.mermaide/project.json`)"). This is the minimal part of task 5.4 that the gates need:
//
// - `.mermaide/project.json`, when it's there, is read and checked against
//   `schemas/v1/project.json` and wins; a file that fails its schema is reported and not used.
// - Otherwise the commands are detected by `@mermaide/project` (task 5.4: package.json, Cargo.toml,
//   pyproject.toml, go.mod, Gradle, and Makefile). Nothing is written here: the Core's
//   `/mermaide/v1/project` routes propose project.json and save what the user confirms.
// - `testRelated` (tests for the edited files, `{files}` replaced) isn't a project.json field; it's
//   detected from the test runner in package.json (Vitest, Jest).
//
// The starter gates are shown to the user, with their commands, before they're installed, so this
// reads a workspace's project.json whether or not it was confirmed through the project routes;
// the verifier (5.5) runs only confirmed commands (`ProjectService.commands`).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { newerVersionMessage, schemaIssues, versionStatus } from "@mermaide/config";
import { detectProject, type ProjectDetection } from "@mermaide/project";

export interface ProjectCommandSet {
  readonly build?: string;
  readonly test?: string;
  readonly typecheck?: string;
  readonly lint?: string;
  /** Tests related to the files in `{files}` (detected only). */
  readonly testRelated?: string;
}

export interface ProjectCommands {
  /** Where the commands came from: project.json, detection (package.json, Makefile), or nowhere. */
  readonly source: "project.json" | "detected" | "none";
  /** project.json, or the files the commands were detected from. */
  readonly files: readonly string[];
  readonly commands: ProjectCommandSet;
  /** Why project.json wasn't used, when it's there but fails its schema. */
  readonly problem: string | null;
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stringsOf = (value: unknown): Record<string, string> => (isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {});

const FIELDS = ["build", "test", "typecheck", "lint", "testRelated"] as const;

/** The gates' commands from a detection: the first candidate of each field, and the files they came from. */
function fromDetection(workspace: string, detection: ProjectDetection): { readonly commands: ProjectCommandSet; readonly files: readonly string[] } {
  const commands: { -readonly [K in keyof ProjectCommandSet]: ProjectCommandSet[K] } = {};
  const files = new Set<string>();
  for (const field of FIELDS) {
    const candidate = detection.candidates.find((item) => item.field === field);
    if (!candidate || typeof candidate.value !== "string") continue;
    commands[field] = candidate.value;
    for (const evidence of candidate.evidence) files.add(evidence.file);
  }
  const manifests = detection.manifests.map((manifest) => manifest.file).filter((file) => files.has(file));
  return { commands, files: manifests.map((file) => path.join(workspace, ...file.split("/"))) };
}

/** The workspace's project commands: `.mermaide/project.json` if it's valid, else detected. */
export function projectCommands(workspace: string): ProjectCommands {
  const file = path.join(workspace, ".mermaide", "project.json");
  let problem: string | null = null;
  const detected = fromDetection(workspace, detectProject(workspace));
  if (existsSync(file)) {
    try {
      const raw = readJson(file);
      // A project.json from a newer Mermaide is read as far as this build understands it (R52.1).
      const version = versionStatus("project", raw);
      const newer = version.status === "newer" ? `${file} ${newerVersionMessage("project", version.version)}` : null;
      const data = version.status === "newer" || version.status === "older" ? { ...(isRecord(raw) ? raw : {}), version: 1 } : raw;
      const issues = schemaIssues("project", data);
      if (issues.length === 0 && isRecord(data)) {
        const set = stringsOf(data);
        const related = detected.commands.testRelated;
        const commands: ProjectCommandSet = {
          ...(set.build ? { build: set.build } : {}),
          ...(set.test ? { test: set.test } : {}),
          ...(set.typecheck ? { typecheck: set.typecheck } : {}),
          ...(set.lint ? { lint: set.lint } : {}),
          ...(set.test && related ? { testRelated: related } : {}),
        };
        return { source: "project.json", files: [file], commands, problem: newer };
      }
      problem = `${file} doesn't match its schema: ${issues.map((issue) => `${issue.path || "file"} ${issue.message}`).join("; ")}`;
    } catch (error) {
      problem = `${file} doesn't parse: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { source: detected.files.length > 0 ? "detected" : "none", files: detected.files, commands: detected.commands, problem };
}
