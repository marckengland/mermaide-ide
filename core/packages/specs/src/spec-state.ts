// `spec.json`: a spec's workflow, phase, approval hashes, and task runs (design: "Spec engine").
// Never task status: that's tasks.md. The file follows schemas/v1/spec.schema.json and the version
// rules of R52.1 (schemas/versions.mjs): the reader brings an older file to the current version in
// memory and reads a newer one read-only; the writer checks the data against the schema, goes
// through `prepareConfigWrite` (a newer file is refused, an older one is migrated on disk with its
// `.bak-v<N>` first), and writes through a temp file and a rename.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { prepareConfigWrite, schemaIssues, upgradeConfig, writeAtomic, type ConfigMigration, type Issue } from "@mermaide/config";
import type { BugfixReceipt, TaskAttempt, TaskCheck, TaskModelSource, TaskOutcome, TaskReceipt } from "@mermaide/protocol";

export const SPEC_WORKFLOWS = ["requirements-first", "design-first", "quick", "bugfix", "plan"] as const;
export type SpecWorkflow = (typeof SPEC_WORKFLOWS)[number];

export const SPEC_PHASES = ["requirements", "bugfix", "plan", "design", "tasks", "executing", "done", "stale"] as const;
export type SpecPhase = (typeof SPEC_PHASES)[number];

/** The documents an approval is recorded for (`requirements.md`, `bugfix.md`, …). */
export const SPEC_DOCUMENTS = ["requirements", "bugfix", "plan", "design", "tasks"] as const;
export type SpecDocument = (typeof SPEC_DOCUMENTS)[number];

export interface Approval {
  /** SHA-256 of the document's bytes when it was approved (`documentHash`). */
  readonly sha256: string;
  /** ISO 8601 date-time. */
  readonly at: string;
}

/**
 * One run of a task (spec.json `runs`). The design's fields, then the task runner's receipt
 * (`TaskReceipt` without the spec and task, which the key and the file give; `runner.ts`).
 */
export interface TaskRun {
  readonly operationKey?: string;
  readonly sessionId: string;
  readonly executor: "mermaide" | `external:${string}`;
  readonly model?: string;
  readonly role?: string;
  readonly attempts: number;
  readonly costUsd?: number;
  readonly verification?: "passed" | "failed" | "skipped";
  readonly title?: string;
  readonly outcome?: TaskOutcome;
  readonly modelSource?: TaskModelSource;
  readonly maxAttempts?: number;
  readonly attemptResults?: readonly TaskAttempt[];
  readonly changedFiles?: readonly string[];
  readonly hooks?: TaskReceipt["hooks"];
  readonly reason?: string | null;
  readonly attentionId?: string | null;
  readonly startedAt?: string;
  readonly durationMs?: number;
  readonly at: string;
}

export const PLAN_EXECUTION_OUTCOMES = ["running", "completed", "failed", "interrupted"] as const;

export interface PlanExecution {
  readonly sessionId: string;
  readonly turnId: string;
  /** The approved plan.md's SHA-256: the text the build turn carried. */
  readonly sha256: string;
  readonly at: string;
  readonly outcome: (typeof PLAN_EXECUTION_OUTCOMES)[number];
  readonly reason?: string;
}

/** A reproduction file and its SHA-256 (workspace-relative, forward slashes). */
export interface ReproductionPin {
  readonly path: string;
  readonly sha256: string;
}

/** A Bug Fix spec's reproduction as it last ran on the unfixed code (task 5.6): it reproduces the bug when `before` failed. */
export interface BugfixReproduction {
  readonly command: string;
  /** bugfix.md's SHA-256 when it ran. */
  readonly sha256: string;
  /** The reproduction's files pinned by SHA-256 when it ran (`reproductionPins` in bugfix.ts): the fix counts only while they still match. */
  readonly files: readonly ReproductionPin[];
  readonly before: TaskCheck;
  readonly at: string;
}

/** A Bug Fix run as spec.json keeps it (`BugfixReceipt` without the spec, which the folder gives). */
export type BugfixRun = Omit<BugfixReceipt, "spec" | "root">;

export interface SpecState {
  readonly version: 1;
  readonly workflow: SpecWorkflow;
  readonly phase: SpecPhase;
  /** null (or missing): not approved. */
  readonly approvals: { readonly [D in SpecDocument]?: Approval | null };
  /** While `phase` is `stale`: the phase it left, which it returns to (R3.7). */
  readonly staleFrom?: Exclude<SpecPhase, "stale">;
  /** Each document's phase session, so feedback reaches the session that wrote the draft. */
  readonly sessions?: { readonly [D in SpecDocument]?: string };
  /** Keyed by the task's id in tasks.md. */
  readonly runs?: Readonly<Record<string, readonly TaskRun[]>>;
  /** The Plan workflow's last "Approve and execute": the build turn and the approved plan.md's SHA-256 it carried. */
  readonly execution?: PlanExecution;
  /** A Bug Fix spec's reproduction on the unfixed code, and its runs' receipts (task 5.6, R3.8). */
  readonly bugfix?: { readonly reproduction?: BugfixReproduction; readonly runs?: readonly BugfixRun[] };
  /** Attempts per task before it fails (the task runner's default is 3). */
  readonly maxAttempts?: number;
  readonly git?: { readonly branchPerSpec?: boolean; readonly commitPerTask?: boolean; readonly baseBranch?: string };
}

/** The hash an approval records: SHA-256 of the file's bytes, lower-case hex. */
export function documentHash(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export type SpecStateRead =
  | {
      readonly ok: true;
      readonly state: SpecState;
      /** From a newer Mermaide: read as far as this build understands it, and not written. */
      readonly readOnly: boolean;
      /** An older file brought to the current version in memory (the writer saves it). */
      readonly migrated?: { readonly from: number; readonly to: number; readonly changes: readonly string[] };
    }
  | { readonly ok: false; readonly reason: "missing" | "io" | "parse" | "invalid" | "migration"; readonly message: string; readonly issues: readonly Issue[] };

const failure = (reason: Extract<SpecStateRead, { ok: false }>["reason"], message: string, issues: readonly Issue[] = []): SpecStateRead => ({ ok: false, reason, message, issues });

// Store the diagnostic in the existing v1 log field so earlier builds can still open the spec.
const LISTENER_DENIED_HEADER = "[Mermaide verification: denied loopback listener]\n";
const canReportListenerDenial = (check: TaskCheck) => check.sandboxed && (check.status === "failed" || check.status === "timeout");

function encodeCheck(check: TaskCheck): TaskCheck {
  const { diagnostic, ...stored } = check;
  if (diagnostic === "loopback_listener_denied" && canReportListenerDenial(check)) {
    return { ...stored, output: LISTENER_DENIED_HEADER + stored.output.slice(-(2000 - LISTENER_DENIED_HEADER.length)) };
  }
  // Keep a command's own first line distinct from the persisted diagnostic header.
  return stored.output.startsWith(LISTENER_DENIED_HEADER) ? { ...stored, output: "\n" + stored.output.slice(0, 1999) } : stored;
}

function decodeCheck(check: TaskCheck): TaskCheck {
  if (!canReportListenerDenial(check) || !check.output.startsWith(LISTENER_DENIED_HEADER)) return check;
  return { ...check, diagnostic: "loopback_listener_denied", output: check.output.slice(LISTENER_DENIED_HEADER.length) };
}

function mapReceiptChecks(state: SpecState, map: (check: TaskCheck) => TaskCheck): SpecState {
  const mapAttempt = <T extends { readonly checks: readonly TaskCheck[] }>(attempt: T): T => ({ ...attempt, checks: attempt.checks.map(map) });
  const { runs, bugfix } = state;
  return {
    ...state,
    ...(runs && { runs: Object.fromEntries(Object.entries(runs).map(([id, history]) => [id, history.map(run =>
      run.attemptResults ? { ...run, attemptResults: run.attemptResults.map(mapAttempt) } : run)])) }),
    ...(bugfix && { bugfix: {
      ...bugfix,
      ...(bugfix.reproduction && { reproduction: { ...bugfix.reproduction, before: map(bugfix.reproduction.before) } }),
      ...(bugfix.runs && { runs: bugfix.runs.map(run => ({
        ...run,
        before: run.before && map(run.before),
        after: run.after && map(run.after),
        attemptResults: run.attemptResults.map(attempt => ({ ...mapAttempt(attempt), reproduction: attempt.reproduction && map(attempt.reproduction) })),
      })) }),
    } }),
  };
}

/** The schema check that makes data a `SpecState`. */
function checked(data: unknown): { readonly state: SpecState } | { readonly issues: Issue[] } {
  const issues = schemaIssues("spec", data);
  // The schema is the type's source of truth; after it passes, the data has SpecState's shape.
  return issues.length === 0 ? { state: mapReceiptChecks(data as SpecState, decodeCheck) } : { issues };
}

/** Read and check a `spec.json`. Nothing is written. */
export function readSpecState(file: string, admittedText?: string): SpecStateRead {
  let text: string;
  if (admittedText !== undefined) text = admittedText;
  else try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return missing ? failure("missing", `${file} doesn't exist`) : failure("io", `${file} can't be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return failure("parse", `${file} doesn't parse: ${error instanceof Error ? error.message : String(error)}`);
  }
  const upgrade = upgradeConfig({ schema: "spec", text, data, name: "spec" });
  switch (upgrade.status) {
    case "failed":
      return failure("migration", `${file} ${upgrade.message}`);
    case "current":
    case "unknown":
    case "newer":
    case "migrated": {
      const result = checked(upgrade.data);
      if ("issues" in result) return failure("invalid", `${file} doesn't match the spec schema: ${result.issues.map((issue) => `${issue.path || "/"} ${issue.message}`).join("; ")}`, result.issues);
      if (upgrade.status === "migrated") return { ok: true, state: result.state, readOnly: false, migrated: { from: upgrade.from, to: upgrade.to, changes: upgrade.changes } };
      return { ok: true, state: result.state, readOnly: upgrade.status === "newer" };
    }
    default: {
      const exhaustive: never = upgrade;
      return exhaustive;
    }
  }
}

export type SpecStateWrite =
  | { readonly ok: true; readonly changed: boolean; readonly migration?: ConfigMigration }
  | { readonly ok: false; readonly reason: "invalid" | "newer" | "migration" | "io" | "missing" | "parse"; readonly message: string; readonly issues: readonly Issue[] };

/** The text Mermaide writes: two-space JSON with a final newline. */
export const formatSpecState = (state: SpecState): string => `${JSON.stringify(mapReceiptChecks(state, encodeCheck), null, 2)}\n`;

/** Check a `SpecState` against the schema and write it (see the file comment for the version rules). */
export function writeSpecState(input: { readonly file: string; readonly state: SpecState }): SpecStateWrite {
  const { file, state } = input;
  const issues = schemaIssues("spec", state);
  if (issues.length > 0) return { ok: false, reason: "invalid", message: `the spec state for ${file} doesn't match the spec schema`, issues };
  const check = prepareConfigWrite({ file, schema: "spec" });
  if (!check.ok) return { ok: false, reason: check.reason, message: check.message, issues: [] };
  const text = formatSpecState(state);
  let current: string | undefined;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    current = undefined;
  }
  const migration = check.migration ? { migration: check.migration } : {};
  if (current === text) return { ok: true, changed: false, ...migration };
  try {
    writeAtomic(file, text);
  } catch (error) {
    return { ok: false, reason: "io", message: `${file} can't be written: ${error instanceof Error ? error.message : String(error)}`, issues: [] };
  }
  return { ok: true, changed: true, ...migration };
}

/**
 * Read, change, and write a `spec.json`. `initial` is used when the file doesn't exist; without
 * it a missing file is an error. A newer (read-only) file is refused before `update` runs.
 */
export function updateSpecState(input: { readonly file: string; readonly update: (state: SpecState) => SpecState; readonly initial?: SpecState }): SpecStateWrite {
  const { file, update, initial } = input;
  const read = readSpecState(file);
  let state: SpecState;
  if (read.ok) {
    if (read.readOnly) return { ok: false, reason: "newer", message: `${file} is from a newer version of Mermaide and is read-only until Mermaide is updated`, issues: [] };
    state = read.state;
  } else if (read.reason === "missing" && initial) {
    state = initial;
  } else {
    // A file that doesn't parse or match the schema isn't overwritten: it's fixed by hand first.
    return { ok: false, reason: read.reason, message: read.message, issues: read.issues };
  }
  return writeSpecState({ file, state: update(state) });
}
