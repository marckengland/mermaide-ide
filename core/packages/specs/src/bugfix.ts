// The Bug Fix workflow's runs (task 5.6, R3.8; design: "Bug Fix workflow"): reproduce, root
// cause, fix, then the verifier. The fix counts only if the reproduction now passes and the rest
// of the suite still passes.
//
//   1. Reproduce (`reproduce`, in the bugfix phase). bugfix.md records the reproduction: a test or
//      a script, as its Reproduction section's `Command:` line. The command runs on the unfixed
//      code through the verifier's path (the permission policy as a shell action, a permission card
//      for an ask, the sandbox, a timeout, redacted output), and it has to FAIL. A reproduction that
//      passes, times out, or can't start, or a bugfix.md without a command or a Root Cause, goes
//      back to the bugfix agent's phase session as requested changes (through the spec engine, so
//      the draft's session, allowance, and events stay the engine's), up to `maxAttempts`; then a
//      `bugfix` attention card. The failing run is kept in spec.json (`bugfix.reproduction`), with
//      the reproduction's files pinned by SHA-256 (`files`): the files the reproduce turns wrote and
//      the workspace files the command names, the spec folder aside. Reproducing an approved spec
//      again (the user changed the reproduction) takes it back to the bugfix phase, unapproved.
//   2. Root cause: bugfix.md's Root Cause section. The spec engine approves bugfix.md (its SHA-256
//      and time, like every document) only when it has a Root Cause and a reproduction command, and
//      that command's recorded run on the unfixed code failed (`reproductionProblem`).
//   3. Fix (`fix`, once bugfix.md is approved): the bugfix agent's turn in its phase session, told
//      not to touch bugfix.md or the reproduction. A confirmed project.json is needed before it
//      starts (the suite is what shows nothing else broke).
//   4. Verify: bugfix.md must still match its approval (else the run is blocked: the approved root
//      cause changed), and every pinned reproduction file must still match its hash (else the
//      attempt fails: a fix that edits or deletes its own test doesn't count, and it's told to
//      restore them), then the reproduction runs again and has to pass, and the verifier's suite
//      (build, the full test command, typecheck, lint) has to pass too. Only then is the spec done.
//      Otherwise the failures go back to the same session, up to `maxAttempts`, then a card.
//
// Every run's receipt, with the reproduction's before and after results, goes into spec.json
// (`bugfix.runs`). A card's "Run the task again" runs the same stage again.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { analyzeShell, relativeInside, shellParserReady, wrapUntrusted } from "@mermaide/policy";
import { MAX_REFERENCE_CHARS, SessionId as SessionIdSchema } from "@mermaide/protocol";
import type { Attention, AttentionId, BugfixAttempt, BugfixEvent, BugfixReceipt, BugfixStage, BugfixState, CreateSessionRequest, CreateTurnRequest, ReferencePart, Result, Session, SessionId, SpecActionResult, TaskCheck, TaskCheckName, TaskOutcome, Turn, TurnId } from "@mermaide/protocol";
import type { SpecError, SpecLocation, SpecTarget } from "./engine.ts";
import { DEFAULT_MAX_ATTEMPTS, MAX_ATTEMPTS_LIMIT } from "./runner.ts";
import { documentHash, updateSpecState, type BugfixReproduction, type BugfixRun, type ReproductionPin } from "./spec-state.ts";
import { failureSummary, type CheckInput, type Verification, type VerifyInput } from "./verifier.ts";

/** The agent that reproduces and fixes the bug (task 5.2). */
export const BUGFIX_AGENT = "bugfix";
/** Receipts kept in spec.json; older ones drop off. */
const RUNS_KEPT = 20;
const KEPT_OUTPUT_CHARS = 1_000;
const REASON_CHARS = 2_000;
const COMMAND_CHARS = 2_000;

// ── bugfix.md ──────────────────────────────────────────────────────────────────

/** What the Bug Fix runs read from bugfix.md. */
export interface BugfixDocument {
  /** The Reproduction section's `Command:` line (the first one), or null. */
  readonly command: string | null;
  /** Whether a Root Cause section has any text. */
  readonly rootCause: boolean;
}

const HEADING = /^##\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
/** `Command: \`…\`` (a bullet, bold, and a closing period allowed), one line. */
const COMMAND_LINE = /^\s*(?:[-*+]\s+)?\**Command\**\s*:\s*\**\s*`([^`\n]+)`\s*\.?\s*$/i;

/** bugfix.md's `## ` sections by their lower-cased title (the first of each), code fences kept out of the headings. */
function sections(text: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  let current: string[] | undefined;
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : HEADING.exec(line);
    if (heading) {
      const title = (heading[1] ?? "").trim().toLowerCase();
      current = found.has(title) ? [] : (found.set(title, []), found.get(title));
      continue;
    }
    current?.push(line);
  }
  return found;
}

export function readBugfixDocument(text: string): BugfixDocument {
  const all = sections(text);
  const reproduction = all.get("reproduction") ?? [];
  const command = reproduction.map((line) => COMMAND_LINE.exec(line)?.[1]?.trim()).find((found): found is string => found !== undefined && found !== "") ?? null;
  const rootCause = (all.get("root cause") ?? []).some((line) => line.replace(/<!--.*?-->/g, "").trim() !== "");
  return { command: command !== null && command.length <= COMMAND_CHARS ? command : null, rootCause };
}

// ── The reproduction's pins ────────────────────────────────────────────────────

/** At most this many files are pinned. */
const PINS_KEPT = 200;

/** `file` relative to the workspace where it lands (symlinks resolved), "/"-separated, or undefined when it's outside or the workspace itself. */
function workspaceFile(workspace: string, file: string): string | undefined {
  const relative = relativeInside(workspace, path.resolve(workspace, file));
  return relative === undefined || relative === "" ? undefined : relative;
}

/** A regular file's SHA-256 now, or null when it's gone or isn't a regular file (a symlink put in its place counts as a change). */
function fileHash(workspace: string, file: string): string | null {
  const absolute = path.join(workspace, ...file.split("/"));
  try {
    if (!lstatSync(absolute).isFile()) return null;
    return documentHash(readFileSync(absolute));
  } catch {
    return null;
  }
}

/**
 * The workspace files a reproduction command names: its words (and a `--flag=value`'s value) and
 * the files it reads by redirect, where they are existing files inside the workspace. Words the
 * shell expands at run time are left out.
 */
export function commandPaths(input: { readonly workspace: string; readonly command: string }): string[] {
  const words: string[] = [];
  if (shellParserReady()) {
    const analysis = analyzeShell(input.command);
    for (const command of analysis.commands) words.push(...command.argv.filter((_word, i) => command.dynamic[i] !== true));
    for (const redirect of analysis.redirects) if (redirect.reads && !redirect.dynamic) words.push(redirect.target);
  } else {
    words.push(...input.command.split(/[\s;&|()<>]+/).map((word) => word.replace(/^['"]|['"]$/g, "")));
  }
  const found = new Set<string>();
  for (const word of words) {
    const equals = word.indexOf("=");
    for (const candidate of equals > 0 ? [word, word.slice(equals + 1)] : [word]) {
      if (candidate === "" || candidate.includes("\0")) continue;
      const file = workspaceFile(input.workspace, candidate);
      if (file !== undefined && fileHash(input.workspace, file) !== null) found.add(file);
    }
  }
  return [...found].sort();
}

/** Pin files by their SHA-256 now: workspace-relative, sorted, the gone and the non-regular left out. */
export function pinFiles(input: { readonly workspace: string; readonly files: Iterable<string> }): ReproductionPin[] {
  const pins = new Map<string, string>();
  for (const file of input.files) {
    const relative = workspaceFile(input.workspace, file);
    const sha256 = relative === undefined ? null : fileHash(input.workspace, relative);
    if (relative !== undefined && sha256 !== null) pins.set(relative, sha256);
    if (pins.size > PINS_KEPT) throw new Error(`The reproduction has more than ${PINS_KEPT} regression artifacts; no incomplete pin set was recorded.`);
  }
  return [...pins.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, sha256]) => ({ path: file, sha256 }));
}

/** Resolve regression artifacts without treating an incomplete set as verification evidence. */
function reproductionPins(input: { readonly workspace: string; readonly command: string; readonly text: string; readonly files: readonly string[]; readonly excluded: string }): ReproductionPin[] {
  const declarations = (sections(input.text).get("reproduction") ?? []).filter((line) => /^\s*(?:[-*+]\s+)?\**Files\**\s*:/i.test(line));
  const declared = declarations.flatMap((line) => [...line.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] ?? ""));
  const needsFiles = () => new Error("The reproduction's complete regression artifacts could not be resolved. Add Files: `tests/path`, `fixtures/path` in the Reproduction section, including every regression test, helper, and fixture; then reproduce again.");
  if (declarations.length > 0 && declared.length === 0) throw needsFiles();
  const files = new Set<string>();
  const scripts = new Set<string>();
  const commands = new Set<string>();
  let commandArtifacts = false;
  const outside = (file: string) => file === input.excluded || file.startsWith(`${input.excluded}/`);
  const add = (file: string, required: boolean): void => {
    const rel = workspaceFile(input.workspace, file);
    if (rel === undefined || outside(rel)) {
      if (required) throw needsFiles();
      return;
    }
    const absolute = path.join(input.workspace, rel);
    let info;
    try {
      info = lstatSync(absolute);
    } catch {
      if (required) throw needsFiles();
      return;
    }
    if (info.isSymbolicLink() || relativeInside(input.workspace, realpathSync(absolute)) === undefined) throw needsFiles();
    if (info.isDirectory()) {
      for (const child of readdirSync(absolute)) add(`${rel}/${child}`, true);
    } else if (info.isFile()) {
      files.add(rel);
      if (files.size > PINS_KEPT) throw new Error(`The reproduction has more than ${PINS_KEPT} regression artifacts. Narrow its Files: declaration or command; no incomplete pin set was recorded.`);
    } else if (required) throw needsFiles();
  };
  const inspect = (command: string, nested: boolean): void => {
    if (commands.has(command)) return;
    commands.add(command);
    if (!shellParserReady()) {
      if (declared.length === 0) throw needsFiles();
      for (const file of commandPaths({ workspace: input.workspace, command })) add(file, true);
      return;
    }
    for (const invocation of analyzeShell(command).commands) {
      const [executable, ...args] = invocation.argv;
      if (!executable) continue;
      const name = path.basename(executable);
      const shell = ["sh", "bash", "zsh", "source", "."].includes(name);
      const manager = ["npm", "pnpm", "yarn"].includes(name);
      const interpreter = shell || ["node", "python", "python3", "ruby"].includes(name);
      const delegated = interpreter || manager || /\.(?:sh|bash|zsh)$/.test(executable);
      if ((invocation.dynamic[0] || name === "eval" || name === "cd") && declared.length === 0) throw needsFiles();
      if (nested && !delegated) {
        const leaf = ["grep", "cat", "echo", "printf", "exit", "true", "false", "test", "[", ":", "return"].includes(name);
        if (!leaf && declared.length === 0) throw needsFiles();
        continue;
      }
      if ((invocation.dynamic.some(Boolean) || name === "eval" || name === "cd") && declared.length === 0) throw needsFiles();
      if (manager) {
        const script = args[0] === "run" || args[0] === "run-script" ? args[1] : args[0];
        const manifest = path.join(input.workspace, "package.json");
        try {
          const data = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, unknown> };
          const line = script ? data.scripts?.[script] : undefined;
          if (typeof line !== "string") {
            if (declared.length === 0) throw needsFiles();
          } else {
            add("package.json", true);
            for (const key of [`pre${script}`, script, `post${script}`]) {
              const lifecycle = key ? data.scripts?.[key] : undefined;
              if (typeof lifecycle === "string") inspect(lifecycle, false);
            }
          }
        } catch (error) {
          if (declared.length === 0) throw error;
        }
        continue;
      }
      for (let index = 0; index < invocation.argv.length; index++) {
        if (invocation.dynamic[index]) continue;
        const word = invocation.argv[index] ?? "";
        const candidate = word.includes("=") ? word.slice(word.indexOf("=") + 1) : word;
        if (!candidate || candidate.startsWith("-")) continue;
        const rel = workspaceFile(input.workspace, candidate);
        if (rel === undefined) continue;
        add(candidate, false);
        if ([...files].some((file) => file === rel || file.startsWith(`${rel}/`))) commandArtifacts = true;
        if (!files.has(rel) || scripts.has(rel)) continue;
        scripts.add(rel);
        const content = readFileSync(path.join(input.workspace, rel), "utf8");
        if ((shell && index === 1) || /\.(?:sh|bash|zsh)$/.test(rel) || /^#!.*\b(?:sh|bash|zsh)\b/.test(content)) inspect(content, true);
        else if (/\.(?:[cm]?[jt]s|py|rb)$/.test(rel) && /\b(?:import|require|exec|eval)\b/.test(content) && declared.length === 0) throw needsFiles();
      }
    }
  };
  for (const file of input.files) add(file, false);
  const direct = commandPaths({ workspace: input.workspace, command: input.command });
  for (const file of direct) add(file, true);
  if (direct.length > 0) commandArtifacts = true;
  for (const file of declared) add(file, true);
  inspect(input.command, false);
  if (files.size === 0 || (declared.length === 0 && !commandArtifacts)) throw needsFiles();
  const pins = pinFiles({ workspace: input.workspace, files });
  if (pins.length !== files.size) throw needsFiles();
  return pins;
}

/** The pinned files that changed or are gone since they were pinned: `path`, or `path (deleted)`. */
export function pinChanges(input: { readonly workspace: string; readonly pins: readonly ReproductionPin[] }): string[] {
  const changed: string[] = [];
  for (const pin of input.pins) {
    const now = fileHash(input.workspace, pin.path);
    if (now === null) changed.push(`${pin.path} (deleted)`);
    else if (now !== pin.sha256) changed.push(pin.path);
  }
  return changed;
}

/** What a fix attempt that changed the reproduction's files is told (and the card, when it's the last). */
export function pinnedFilesMessage(changed: readonly string[]): string {
  return [
    `The reproduction's files changed: ${changed.join(", ")}; restore them — fix the code, not the test. The attempt doesn't count, and the reproduction didn't run.`,
    "If the reproduction itself has to change, that's the user's decision: they reproduce the bug again with the changed reproduction (it has to fail on the unfixed code) and approve bugfix.md again.",
  ].join("\n");
}

/**
 * Why bugfix.md can't be approved yet, or null when it can: it has a Root Cause and a reproduction
 * command, that command's recorded run on the unfixed code failed, and the reproduction's pinned
 * files still match.
 */
export function reproductionProblem(input: { readonly workspace: string; readonly text: string | null; readonly recorded: BugfixReproduction | undefined }): string | null {
  if (input.text === null) return "bugfix.md doesn't exist yet.";
  const document = readBugfixDocument(input.text);
  if (!document.rootCause) return "bugfix.md has no Root Cause: record the root cause (a `## Root Cause` section) before it's approved.";
  if (document.command === null) return "bugfix.md's Reproduction section has no `Command:` line: record the reproduction's command (a failing test or a script) before it's approved.";
  const { recorded } = input;
  if (recorded?.command !== document.command) return `The reproduction \`${document.command}\` hasn't been run on the unfixed code yet: reproduce the bug first (POST /mermaide/v1/specs/:id/bugfix/reproduce), then approve bugfix.md.`;
  if (recorded.before.status !== "failed") return `The reproduction \`${document.command}\` ${statusText(recorded.before)} on the unfixed code, so it doesn't reproduce the bug: reproduce it again before approving bugfix.md.`;
  const changed = pinChanges({ workspace: input.workspace, pins: recorded.files });
  if (changed.length > 0) return `The reproduction's files changed since it was reproduced: ${changed.join(", ")}. Restore them, or reproduce the bug again with the changed reproduction (it has to fail on the unfixed code) and approve bugfix.md again.`;
  return null;
}

const statusText = (check: Pick<TaskCheck, "status" | "exitCode">): string => {
  switch (check.status) {
    case "passed":
      return "passed";
    case "failed":
      return `failed (exit code ${check.exitCode ?? "?"})`;
    case "timeout":
      return "timed out";
    case "denied":
      return "wasn't allowed to run";
    case "error":
      return "couldn't run";
    case "skipped":
      return "didn't run";
    default: {
      const _exhaustive: never = check.status;
      return _exhaustive;
    }
  }
};

// ── The runner ─────────────────────────────────────────────────────────────────

type HostError = { readonly kind: string; readonly message: string };

/** What the Bug Fix runs need from the agent engine (`Engine` has this shape). */
export interface BugfixHost {
  createSession(input: CreateSessionRequest): Result<Session, HostError>;
  getSession(id: SessionId): Result<Session, HostError>;
  readonly turns: {
    submit(sessionId: SessionId, input: CreateTurnRequest): Result<Turn, HostError>;
    raiseAttention(input: { readonly kind: "bugfix"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly detail: Extract<Attention, { kind: "bugfix" }>["detail"] }): Result<Attention, HostError>;
    whenResolved(id: AttentionId, signal?: AbortSignal): Promise<Attention | undefined>;
  };
  whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined>;
  abort(turnId: TurnId): void;
  editedFiles(turnId: TurnId): readonly string[];
}

/** What the Bug Fix runs need from the spec engine. */
export interface BugfixSpecs {
  locate(target: SpecTarget): Result<SpecLocation, SpecError>;
  start(target: SpecTarget, document: "bugfix", request: { readonly prompt?: string | undefined; readonly model?: string | null | undefined }): Result<SpecActionResult, SpecError>;
  requestChanges(target: SpecTarget, document: "bugfix", request: { readonly feedback: string }): Result<SpecActionResult, SpecError>;
  /** The fix is verified: executing → done. */
  bugfixFixed(target: SpecTarget): Result<unknown, SpecError>;
  /** The reproduction is recorded again after bugfix.md's approval: back to the bugfix phase, unapproved. */
  reopenBugfix(target: SpecTarget): Result<unknown, SpecError>;
}

export interface BugfixRunnerOptions {
  readonly workspace: string;
  readonly host: BugfixHost;
  readonly specs: BugfixSpecs;
  /** The task verifier: the suite (`verify`), one command through the same path (`check`), and whether project.json is confirmed (`ready`). */
  readonly verifier: { verify(input: VerifyInput): Promise<Verification>; check(input: CheckInput): Promise<TaskCheck>; ready(): { readonly ok: true } | { readonly ok: false; readonly reason: string } };
  readonly maxAttempts?: number;
  readonly clock?: () => number;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
  /** Each step of a run, for the Core's `mermaide.bugfix` SSE event. It mustn't throw. */
  readonly onEvent?: (event: BugfixEvent) => void;
}

export interface BugfixRequest {
  /** The bug, for the first turn of a reproduction whose bugfix.md isn't written yet. */
  readonly prompt?: string | undefined;
  readonly model?: string | null | undefined;
  readonly maxAttempts?: number | undefined;
  readonly signal?: AbortSignal;
}

export interface BugfixReport {
  readonly receipt: BugfixReceipt;
  /** Set when the receipt couldn't be saved. */
  readonly receiptError: string | null;
}

export interface StartedBugfix {
  readonly state: BugfixState;
  readonly done: Promise<Result<BugfixReport, SpecError>>;
}

interface Running {
  readonly controller: AbortController;
  current: { stage: BugfixStage; sessionId: SessionId | null; turnId: TurnId | null; attempt: number };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const conflict = (message: string): Result<never, SpecError> => ({ ok: false, error: { kind: "conflict", message } });
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const toSlash = (file: string): string => file.split(path.sep).join("/");
const keptCheck = (check: TaskCheck): TaskCheck => ({ ...check, output: check.status === "passed" ? "" : check.output.slice(-KEPT_OUTPUT_CHARS) });
const keptAttempt = (attempt: BugfixAttempt): BugfixAttempt => ({ ...attempt, reproduction: attempt.reproduction && keptCheck(attempt.reproduction), checks: attempt.checks.map(keptCheck) });

export class BugfixRunner {
  readonly #options: BugfixRunnerOptions;
  readonly #clock: () => number;
  readonly #abort = new AbortController();
  readonly #running = new Map<string, Running>();
  readonly #pending = new Set<Promise<unknown>>();

  constructor(options: BugfixRunnerOptions) {
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
  }

  close(): void {
    this.#abort.abort();
  }

  get busy(): boolean { return this.#pending.size > 0 || this.#running.size > 0; }

  async idle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  /** A Bug Fix spec now (`BugfixState`). */
  state(target: SpecTarget): Result<BugfixState, SpecError> {
    const located = this.#bugfixSpec(target);
    return located.ok ? { ok: true, value: this.#stateOf(located.value) } : located;
  }

  /** Stop the spec's run; `stopped` is false when nothing runs. */
  stop(target: SpecTarget): Result<{ readonly stopped: boolean; readonly state: BugfixState }, SpecError> {
    const located = this.#bugfixSpec(target);
    if (!located.ok) return located;
    const running = this.#running.get(located.value.key);
    running?.controller.abort();
    return { ok: true, value: { stopped: running !== undefined, state: this.#stateOf(located.value) } };
  }

  /** Start the reproduce stage (see the file comment) and return once it runs, or why it can't. */
  startReproduce(target: SpecTarget, request: BugfixRequest = {}): Result<StartedBugfix, SpecError> {
    return this.#start(target, "reproduce", request);
  }

  /** Start the fix stage (see the file comment) and return once it runs, or why it can't. */
  startFix(target: SpecTarget, request: BugfixRequest = {}): Result<StartedBugfix, SpecError> {
    return this.#start(target, "fix", request);
  }

  async reproduce(target: SpecTarget, request: BugfixRequest = {}): Promise<Result<BugfixReport, SpecError>> {
    const started = this.startReproduce(target, request);
    return started.ok ? started.value.done : started;
  }

  async fix(target: SpecTarget, request: BugfixRequest = {}): Promise<Result<BugfixReport, SpecError>> {
    const started = this.startFix(target, request);
    return started.ok ? started.value.done : started;
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  #bugfixSpec(target: SpecTarget): Result<SpecLocation, SpecError> {
    const located = this.#options.specs.locate(target);
    if (!located.ok) return located;
    if (located.value.state.workflow !== "bugfix") return conflict(`${located.value.rel} is a ${located.value.state.workflow} spec, not a Bug Fix spec.`);
    return located;
  }

  #text(spec: SpecLocation): string | null {
    try {
      return readFileSync(path.join(spec.dir, "bugfix.md"), "utf8");
    } catch {
      return null;
    }
  }

  #stateOf(spec: SpecLocation): BugfixState {
    const running = this.#running.get(spec.key);
    const text = this.#text(spec);
    const document = text === null ? { command: null, rootCause: false } : readBugfixDocument(text);
    const recorded = spec.state.bugfix?.reproduction;
    const problem = reproductionProblem({ workspace: this.#options.workspace, text, recorded });
    const receipts = (spec.state.bugfix?.runs ?? []).map((run): BugfixReceipt => ({ ...run, spec: spec.ref.id, root: spec.ref.root }));
    return {
      id: spec.ref.id,
      root: spec.ref.root,
      phase: spec.state.phase,
      running: running ? { ...running.current } : null,
      reproduction: { command: document.command, rootCause: document.rootCause, recorded: recorded ? { ...recorded, files: recorded.files.map((pin) => ({ ...pin })) } : null, ready: problem === null, problem },
      receipts,
    };
  }

  #emit(spec: SpecLocation, event: DistributiveOmit<BugfixEvent, "id" | "root">): void {
    try {
      const full: BugfixEvent = { ...event, id: spec.ref.id, root: spec.ref.root };
      this.#options.onEvent?.(full);
    } catch (error) {
      this.#options.log?.("a bugfix event's listener failed", { spec: spec.rel, reason: event.reason, error: error instanceof Error ? error.message : String(error) });
    }
  }

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  #start(target: SpecTarget, stage: BugfixStage, request: BugfixRequest): Result<StartedBugfix, SpecError> {
    const located = this.#bugfixSpec(target);
    if (!located.ok) return located;
    let spec = located.value;
    if (spec.readOnly) return conflict(`${spec.rel}spec.json is from a newer version of Mermaide and is read-only until Mermaide is updated.`);
    if (this.#running.has(spec.key)) return conflict(`${spec.rel} is already running its ${this.#running.get(spec.key)?.current.stage ?? "bugfix"} stage: stop that run first.`);
    const ready = stage === "reproduce" ? this.#canReproduce(spec) : this.#canFix(spec);
    if (!ready.ok) return ready;
    const maxAttempts = request.maxAttempts ?? spec.state.maxAttempts ?? this.#options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) return { ok: false, error: { kind: "invalid_input", message: `maxAttempts: a whole number from 1 to ${MAX_ATTEMPTS_LIMIT}` } };
    if (stage === "reproduce" && spec.state.phase !== "bugfix") {
      // A changed reproduction goes back through approval: bugfix.md is unapproved until it's approved with the new one.
      const reopened = this.#options.specs.reopenBugfix(spec.ref);
      if (!reopened.ok) return reopened;
      const fresh = this.#options.specs.locate(spec.ref);
      if (!fresh.ok) return fresh;
      spec = fresh.value;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, controller.signal, ...(request.signal ? [request.signal] : [])]);
    const sessionId = this.#phaseSession(spec)?.id ?? null;
    const running: Running = { controller, current: { stage, sessionId, turnId: null, attempt: 0 } };
    this.#running.set(spec.key, running);
    const state = this.#stateOf(spec);
    this.#emit(spec, { stage, reason: "started", sessionId, maxAttempts });
    const work = (async (): Promise<Result<BugfixReport, SpecError>> => {
      try {
        const report = await (stage === "reproduce" ? this.#reproduce(spec, request, maxAttempts, signal, running) : this.#fix(spec, request, maxAttempts, signal, running));
        this.#emit(spec, { stage, reason: "finished", outcome: report.receipt.outcome, attempts: report.receipt.attempts, attentionId: report.receipt.attentionId, receiptSaved: report.receiptError === null });
        return { ok: true, value: report };
      } catch (error) {
        this.#options.log?.("a bugfix run ended with an error", { spec: spec.rel, stage, error: error instanceof Error ? error.message : String(error) });
        return { ok: false, error: { kind: "storage", message: error instanceof Error ? error.message : String(error) } };
      } finally {
        this.#running.delete(spec.key);
      }
    })();
    return { ok: true, value: { state, done: this.#track(work) } };
  }

  /** In the bugfix phase, or approved and not yet fixed (executing, stale): the new reproduction is approved again before a fix counts against it. */
  #canReproduce(spec: SpecLocation): Result<void, SpecError> {
    const { phase } = spec.state;
    if (phase === "bugfix" || phase === "executing" || phase === "stale") return { ok: true, value: undefined };
    return conflict(`The spec is ${phase}: the bug is fixed and verified already.`);
  }

  #canFix(spec: SpecLocation): Result<void, SpecError> {
    const { phase } = spec.state;
    if (phase === "bugfix") return conflict("bugfix.md isn't approved yet: reproduce the bug, then approve bugfix.md, then run the fix.");
    if (phase === "stale") return conflict("The spec is stale: bugfix.md changed since it was approved. Approve it again before the fix runs.");
    const changed = this.#bugfixChanged(spec);
    if (changed) return conflict(changed);
    const problem = reproductionProblem({ workspace: this.#options.workspace, text: this.#text(spec), recorded: spec.state.bugfix?.reproduction });
    if (problem) return conflict(problem);
    const incomplete = this.#pinSetProblem(spec);
    if (incomplete) return conflict(incomplete);
    // The suite is what shows the fix broke nothing else: without a confirmed project.json it can't run.
    const ready = this.#options.verifier.ready();
    if (!ready.ok) return conflict(`The fix can't be verified: ${ready.reason}`);
    return { ok: true, value: undefined };
  }

  /** Why bugfix.md no longer matches its approval, or null. */
  #bugfixChanged(spec: SpecLocation): string | null {
    const approval = spec.state.approvals.bugfix;
    if (!approval) return "bugfix.md isn't approved.";
    const text = this.#text(spec);
    if (text === null) return "bugfix.md is gone since it was approved.";
    return documentHash(text) === approval.sha256 ? null : "bugfix.md changed since it was approved (the approved root cause and reproduction no longer hold): review and approve it again.";
  }

  /** The bugfix agent's phase session: the one spec.json names, else a new one, recorded there so the spec engine's feedback reaches it too. */
  #phaseSession(spec: SpecLocation): Session | undefined {
    const known = SessionIdSchema.safeParse(spec.state.sessions?.bugfix);
    if (known.success) {
      const session = this.#options.host.getSession(known.data);
      if (session.ok && session.value.agent === BUGFIX_AGENT) return session.value;
    }
    return undefined;
  }

  #ensureSession(spec: SpecLocation, model: string | null | undefined): Result<Session, SpecError> {
    const fresh = this.#options.specs.locate(spec.ref);
    const existing = this.#phaseSession(fresh.ok ? fresh.value : spec);
    if (existing) return { ok: true, value: existing };
    const created = this.#options.host.createSession({ title: clip(`${spec.ref.id}: bugfix.md`, 200), type: "spec-bugfix", mode: "autopilot", agent: BUGFIX_AGENT, ...(model === undefined ? {} : { model }) });
    if (!created.ok) return { ok: false, error: { kind: "unavailable", message: `The bugfix session couldn't be created: ${created.error.message}` } };
    const saved = updateSpecState({ file: path.join(spec.dir, "spec.json"), update: (state) => ({ ...state, sessions: { ...state.sessions, bugfix: created.value.id } }), initial: spec.state });
    if (!saved.ok) return { ok: false, error: { kind: "storage", message: saved.message } };
    return { ok: true, value: created.value };
  }

  /** Wait for a turn; on abort, stop it and wait (briefly) for it to end. */
  async #whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined> {
    const ended = await this.#options.host.whenEnded(turnId, signal);
    if (ended) return ended;
    this.#options.host.abort(turnId);
    await this.#options.host.whenEnded(turnId, AbortSignal.timeout(10_000));
    return undefined;
  }

  #changedFiles(turns: readonly TurnId[]): string[] {
    const files = new Set<string>();
    for (const turnId of turns) {
      for (const file of this.#options.host.editedFiles(turnId)) {
        const absolute = path.resolve(this.#options.workspace, file);
        const relative = relativeInside(this.#options.workspace, absolute);
        files.add(toSlash(relative !== undefined && relative !== "" ? relative : file));
      }
    }
    return [...files].sort();
  }

  /** Pins for these files, the spec's own folder aside (bugfix.md has its approval; spec.json is Mermaide's). */
  #reproductionPins(spec: SpecLocation, files: readonly string[], command: string, text: string): ReproductionPin[] {
    const excluded = relativeInside(this.#options.workspace, spec.dir);
    if (excluded === undefined || excluded === "") throw new Error("The spec folder must be inside the workspace.");
    return reproductionPins({ workspace: this.#options.workspace, files, command, text, excluded });
  }

  #pinSetProblem(spec: SpecLocation): string | null {
    const recorded = spec.state.bugfix?.reproduction;
    if (!recorded) return "No reproduction is recorded.";
    try {
      const current = this.#reproductionPins(spec, recorded.files.map((pin) => pin.path), recorded.command, this.#text(spec) ?? "");
      const known = new Set(recorded.files.map((pin) => pin.path));
      if (current.some((pin) => !known.has(pin.path))) return "The recorded reproduction's regression artifact set is incomplete or changed. Reproduce and approve it again before fixing.";
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  #runCheck(spec: SpecLocation, command: string, sessionId: SessionId | null, stage: BugfixStage, signal: AbortSignal): Promise<TaskCheck> {
    const subject = stage === "reproduce" ? `Reproducing the bug of Bug Fix spec ${spec.ref.id} on the unfixed code` : `Verifying the fix of Bug Fix spec ${spec.ref.id}`;
    return this.#options.verifier.check({ name: "reproduction", command, subject, signal, ...(sessionId === null ? {} : { sessionId }) });
  }

  async #reproduce(spec: SpecLocation, request: BugfixRequest, maxAttempts: number, signal: AbortSignal, running: Running): Promise<BugfixReport> {
    const started = this.#clock();
    const startedAt = this.#now();
    const attempts: BugfixAttempt[] = [];
    const turns: TurnId[] = [];
    let sessionId: SessionId | null = running.current.sessionId;
    let feedback: string | null = null;
    let outcome: TaskOutcome = "failed";
    let reason: string | null = null;
    let command: string | null = null;
    let before: TaskCheck | null = null;
    const pinned = (spec.state.bugfix?.reproduction?.files ?? []).map((pin) => pin.path);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      running.current = { stage: "reproduce", sessionId, turnId: null, attempt };
      const attemptStart = this.#clock();
      const attemptAt = this.#now();
      let turn: BugfixAttempt["turn"] = null;
      let turnId: TurnId | null = null;
      const record = (reproduction: TaskCheck | null) => {
        attempts.push({ attempt, turnId, turn, reproduction, verification: null, checks: [], startedAt: attemptAt, durationMs: Math.max(0, Math.round(this.#clock() - attemptStart)) });
        this.#emit(spec, { stage: "reproduce", reason: "checked", attempt, reproduction: reproduction?.status ?? null, verification: null, failedChecks: reproduction && reproduction.status !== "failed" ? ["reproduction"] : [] });
      };
      // A turn when there's feedback from the last attempt, or no bugfix.md to run yet.
      if (feedback !== null || this.#text(spec) === null) {
        const launched = this.#text(spec) === null ? this.#options.specs.start(spec.ref, "bugfix", { prompt: feedback ?? request.prompt, model: request.model }) : this.#options.specs.requestChanges(spec.ref, "bugfix", { feedback: feedback ?? "" });
        if (!launched.ok || !launched.value.turn || !launched.value.session) {
          reason = `The bugfix agent's turn couldn't start: ${launched.ok ? "no turn was started" : launched.error.message}`;
          break;
        }
        sessionId = launched.value.session.id;
        turnId = launched.value.turn.id;
        turns.push(turnId);
        running.current = { stage: "reproduce", sessionId, turnId, attempt };
        this.#emit(spec, { stage: "reproduce", reason: "attempt", sessionId, turnId, attempt, maxAttempts });
        const ended = await this.#whenEnded(turnId, signal);
        if (!ended || ended.state === "interrupted") {
          turn = "interrupted";
          record(null);
          outcome = "stopped";
          reason = signal.aborted ? "The run was stopped." : "The bugfix agent's turn was stopped.";
          break;
        }
        turn = ended.state === "failed" ? "failed" : "completed";
        if (ended.state === "failed") {
          record(null);
          reason = `The bugfix agent's turn failed: ${ended.error ?? "unknown error"}`;
          feedback = `Attempt ${attempt} of ${maxAttempts} ended with an error before the reproduction could run: ${ended.error ?? "unknown error"}\n\nContinue: record the reproduction in bugfix.md, and Mermaide runs it when you stop.`;
          continue;
        }
      }
      if (sessionId === null) {
        const session = this.#ensureSession(spec, request.model);
        if (!session.ok) {
          reason = session.error.message;
          break;
        }
        sessionId = session.value.id;
        running.current = { stage: "reproduce", sessionId, turnId, attempt };
      }
      const text = this.#text(spec);
      const document = text === null ? null : readBugfixDocument(text);
      command = document?.command ?? null;
      if (document === null || command === null || !document.rootCause) {
        record(null);
        feedback = [
          `Attempt ${attempt} of ${maxAttempts}: ${document === null ? "bugfix.md wasn't written" : command === null ? "bugfix.md's Reproduction section has no `Command:` line" : "bugfix.md has no Root Cause section"}.`,
          "Record the reproduction in bugfix.md's Reproduction section as one line, `Command: `<the command>``, that runs your failing test or script from the workspace root (it has to fail on the unfixed code), and the root cause under `## Root Cause`. Mermaide runs the command when you stop.",
        ].join("\n");
        reason = feedback;
        continue;
      }
      // The reproduction's files as it runs: the ones its turns wrote (this run's and the last recorded run's) and the ones its command names.
      let files: ReproductionPin[];
      try {
        files = this.#reproductionPins(spec, [...pinned, ...this.#changedFiles(turns)], command, text ?? "");
      } catch (error) {
        outcome = "blocked";
        reason = error instanceof Error ? error.message : String(error);
        break;
      }
      const check = await this.#runCheck(spec, command, sessionId, "reproduce", signal);
      before = check;
      record(check);
      if (check.status !== "skipped" && check.status !== "denied") {
        // The latest run on the unfixed code is the one that counts: bugfix.md can be approved only when it failed.
        const reproduction: BugfixReproduction = { command, sha256: documentHash(text ?? ""), files, before: keptCheck(check), at: this.#now() };
        const saved = updateSpecState({ file: path.join(spec.dir, "spec.json"), update: (state) => ({ ...state, bugfix: { ...state.bugfix, reproduction } }), initial: spec.state });
        if (!saved.ok) {
          reason = `The reproduction ran, but its result couldn't be recorded in spec.json: ${saved.message}`;
          outcome = "blocked";
          break;
        }
      }
      if (check.status === "failed") {
        // It reproduces the bug, and bugfix.md can be approved.
        outcome = "passed";
        reason = null;
        break;
      }
      if (check.status === "skipped") {
        outcome = "stopped";
        reason = "The run was stopped.";
        break;
      }
      if (check.status === "denied") {
        outcome = "blocked";
        reason = `The reproduction \`${command}\` wasn't allowed to run: ${check.output}`;
        break;
      }
      // It didn't fail: it doesn't show the bug.
      const said = check.status === "passed" ? "passed on the unfixed code, so it doesn't reproduce the bug" : `${statusText(check)}: a reproduction has to run to completion and fail`;
      feedback = [
        `Attempt ${attempt} of ${maxAttempts}: Mermaide ran the reproduction \`${command}\` and it ${said}. A reproduction is accepted only when it fails on the unfixed code, for the reason in the report.`,
        wrapUntrusted(check.output === "" ? "(no output)" : check.output),
        "Make the test or script fail the way the bug does (don't fix the bug yet), update bugfix.md's `Command:` line if it changes, and stop. Mermaide runs it again.",
      ].join("\n\n");
      reason = feedback;
    }
    return this.#finish({ spec, stage: "reproduce", request, maxAttempts, started, startedAt, attempts, turns, sessionId, outcome, reason, command, before, after: null });
  }

  async #fix(spec: SpecLocation, request: BugfixRequest, maxAttempts: number, signal: AbortSignal, running: Running): Promise<BugfixReport> {
    const started = this.#clock();
    const startedAt = this.#now();
    const attempts: BugfixAttempt[] = [];
    const turns: TurnId[] = [];
    const recorded = spec.state.bugfix?.reproduction;
    const command = recorded?.command ?? null;
    const before = recorded?.before ?? null;
    let outcome: TaskOutcome = "failed";
    let reason: string | null = null;
    let after: TaskCheck | null = null;
    let failedChecks: TaskCheckName[] = [];
    const session = this.#ensureSession(spec, request.model);
    if (!session.ok || command === null) {
      return this.#finish({ spec, stage: "fix", request, maxAttempts, started, startedAt, attempts, turns, sessionId: null, outcome: "blocked", reason: session.ok ? "No reproduction is recorded." : session.error.message, command, before, after });
    }
    const sessionId = session.value.id;
    const approval = spec.state.approvals.bugfix;
    const pins = recorded?.files ?? [];
    let prompt = fixMessage({ file: `${spec.rel}bugfix.md`, sha256: approval?.sha256 ?? "", command, pinned: pins.map((pin) => pin.path) });
    const text = this.#text(spec) ?? "";
    const truncated = text.length > MAX_REFERENCE_CHARS;
    let references: ReferencePart[] | undefined = [{ type: "reference", kind: "spec", label: `#Spec ${spec.ref.id} bugfix.md`, source: `${spec.rel}bugfix.md`, text: truncated ? text.slice(0, MAX_REFERENCE_CHARS) : text, ...(truncated ? { truncated: true } : {}) }];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      running.current = { stage: "fix", sessionId, turnId: null, attempt };
      const attemptStart = this.#clock();
      const attemptAt = this.#now();
      const submitted = this.#options.host.turns.submit(sessionId, { prompt, agent: BUGFIX_AGENT, ...(request.model ? { model: request.model } : {}), ...(references ? { references } : {}) });
      references = undefined;
      if (!submitted.ok) {
        reason = `The fix's turn couldn't start: ${submitted.error.message}`;
        break;
      }
      const turnId = submitted.value.id;
      turns.push(turnId);
      running.current = { stage: "fix", sessionId, turnId, attempt };
      this.#emit(spec, { stage: "fix", reason: "attempt", sessionId, turnId, attempt, maxAttempts });
      const ended = await this.#whenEnded(turnId, signal);
      const record = (fields: Pick<BugfixAttempt, "turn" | "reproduction" | "verification" | "checks">, reproductionFailed = fields.reproduction !== null && fields.reproduction.status !== "passed") => {
        attempts.push({ attempt, turnId, ...fields, startedAt: attemptAt, durationMs: Math.max(0, Math.round(this.#clock() - attemptStart)) });
        const failed = [...(reproductionFailed ? (["reproduction"] as const) : []), ...fields.checks.filter((check) => check.status !== "passed" && check.status !== "skipped").map((check) => check.name)];
        failedChecks = [...new Set(failed)];
        if (fields.turn === "completed") this.#emit(spec, { stage: "fix", reason: "checked", attempt, reproduction: fields.reproduction?.status ?? null, verification: fields.verification, failedChecks });
      };
      if (!ended || ended.state === "interrupted") {
        record({ turn: "interrupted", reproduction: null, verification: null, checks: [] });
        outcome = "stopped";
        reason = signal.aborted ? "The run was stopped." : "The fix's turn was stopped.";
        break;
      }
      if (ended.state === "failed") {
        record({ turn: "failed", reproduction: null, verification: null, checks: [] });
        reason = `The fix's turn failed: ${ended.error ?? "unknown error"}`;
        prompt = `Attempt ${attempt} of ${maxAttempts} ended with an error before the fix could be checked: ${ended.error ?? "unknown error"}\n\nContinue the fix. Mermaide runs the reproduction and the suite when you stop.`;
        continue;
      }
      // The approved root cause and reproduction must still be the ones the fix is checked against.
      const fresh = this.#options.specs.locate(spec.ref);
      const changed = this.#bugfixChanged(fresh.ok ? fresh.value : spec);
      if (changed) {
        record({ turn: "completed", reproduction: null, verification: null, checks: [] });
        outcome = "blocked";
        reason = changed;
        break;
      }
      // A fix that edits or deletes the reproduction could make it pass without fixing anything: that attempt fails, unrun.
      const moved = pinChanges({ workspace: this.#options.workspace, pins });
      if (moved.length > 0) {
        record({ turn: "completed", reproduction: null, verification: null, checks: [] }, true);
        prompt = [`Attempt ${attempt} of ${maxAttempts}: the fix doesn't count yet.`, pinnedFilesMessage(moved), "When you stop, Mermaide checks those files again, then runs the reproduction and the suite."].join("\n\n");
        reason = prompt;
        continue;
      }
      const incomplete = this.#pinSetProblem(fresh.ok ? fresh.value : spec);
      if (incomplete) {
        record({ turn: "completed", reproduction: null, verification: null, checks: [] });
        outcome = "blocked";
        reason = incomplete;
        break;
      }
      const reproduction = await this.#runCheck(spec, command, sessionId, "fix", signal);
      after = reproduction;
      const suite = reproduction.status === "skipped" || reproduction.status === "denied" ? null : await this.#options.verifier.verify({ pattern: null, sessionId, subject: `Verifying the fix of Bug Fix spec ${spec.ref.id}`, signal });
      record({ turn: "completed", reproduction, verification: suite?.outcome ?? null, checks: [...(suite?.checks ?? [])] });
      if (reproduction.status === "skipped" || suite?.outcome === "stopped") {
        outcome = "stopped";
        reason = "The run was stopped.";
        break;
      }
      if (reproduction.status === "denied") {
        outcome = "blocked";
        reason = `The reproduction \`${command}\` wasn't allowed to run: ${reproduction.output}`;
        break;
      }
      if (suite === null) break;
      if (suite.outcome === "blocked") {
        outcome = "blocked";
        reason = suite.reason;
        break;
      }
      if (suite.outcome === "skipped") {
        outcome = "blocked";
        reason = `${suite.reason} The suite has to pass for the fix to count, so it can't be verified.`;
        break;
      }
      if (reproduction.status === "passed" && suite.outcome === "passed") {
        outcome = "passed";
        reason = null;
        break;
      }
      const parts = [`Attempt ${attempt} of ${maxAttempts}: the fix doesn't count yet.`];
      if (reproduction.status !== "passed") parts.push(`The reproduction \`${command}\` ${statusText(reproduction)}; it has to pass now.`, wrapUntrusted(reproduction.output === "" ? "(no output)" : reproduction.output));
      else parts.push(`The reproduction \`${command}\` passes now.`);
      if (suite.outcome === "failed") parts.push(`The project's suite doesn't pass anymore:\n\n${failureSummary(suite.checks)}`);
      else parts.push("The project's suite passes.");
      parts.push("Fix the cause without changing the reproduction or bugfix.md, then stop. The reproduction and the suite run again.");
      prompt = parts.join("\n\n");
      reason = prompt;
    }
    return this.#finish({ spec, stage: "fix", request, maxAttempts, started, startedAt, attempts, turns, sessionId, outcome, reason, command, before, after, failedChecks });
  }

  /** The receipt, the card for a run that needs the user, and a verified fix's done. */
  #finish(input: {
    readonly spec: SpecLocation;
    readonly stage: BugfixStage;
    readonly request: BugfixRequest;
    readonly maxAttempts: number;
    readonly started: number;
    readonly startedAt: string;
    readonly attempts: readonly BugfixAttempt[];
    readonly turns: readonly TurnId[];
    readonly sessionId: SessionId | null;
    readonly outcome: TaskOutcome;
    readonly reason: string | null;
    readonly command: string | null;
    readonly before: TaskCheck | null;
    readonly after: TaskCheck | null;
    readonly failedChecks?: readonly TaskCheckName[];
  }): BugfixReport {
    const { spec, stage, attempts, outcome, sessionId } = input;
    let attentionId: AttentionId | null = null;
    const { reason } = input;
    if ((outcome === "failed" || outcome === "blocked") && sessionId !== null) {
      const why = reason ?? (stage === "reproduce" ? "The reproduction didn't fail on the unfixed code." : "The fix didn't pass verification.");
      const failedChecks = input.failedChecks ?? (stage === "reproduce" && input.before?.status !== "failed" ? ["reproduction" as const] : []);
      const summary =
        stage === "reproduce"
          ? outcome === "failed"
            ? `Bug Fix ${spec.ref.id}: no reproduction failed on the unfixed code after ${attempts.length} of ${input.maxAttempts} attempts.`
            : `Bug Fix ${spec.ref.id}: the reproduction couldn't run: ${why}`
          : outcome === "failed"
            ? `Bug Fix ${spec.ref.id}: the fix didn't pass verification after ${attempts.length} of ${input.maxAttempts} attempts.`
            : `Bug Fix ${spec.ref.id}: the fix couldn't be verified: ${why}`;
      const raised = this.#options.host.turns.raiseAttention({
        kind: "bugfix",
        sessionId,
        turnId: input.turns.at(-1) ?? null,
        source: `${spec.ref.root}/${spec.ref.id}#bugfix:${stage}@${input.startedAt}`,
        summary: clip(summary, 2000),
        detail: { spec: spec.ref.id, root: spec.ref.root, stage, outcome, attempts: attempts.length, maxAttempts: input.maxAttempts, reason: clip(why, 2000), failedChecks: [...new Set(failedChecks)] },
      });
      if (raised.ok) {
        attentionId = raised.value.id;
        this.#watchCard(spec, stage, raised.value.id, input.request);
      } else {
        this.#options.log?.("a bugfix attention card couldn't be raised", { spec: spec.rel, stage, error: raised.error.message });
      }
    }
    const session = sessionId === null ? undefined : this.#options.host.getSession(sessionId);
    const receipt: BugfixReceipt = {
      spec: spec.ref.id,
      root: spec.ref.root,
      stage,
      outcome,
      sessionId,
      model: input.request.model ?? (session?.ok ? session.value.model : null) ?? null,
      attempts: attempts.length,
      maxAttempts: input.maxAttempts,
      attemptResults: attempts.map((attempt) => ({ ...attempt, reproduction: attempt.reproduction && { ...attempt.reproduction }, checks: attempt.checks.map((check) => ({ ...check })) })),
      command: input.command,
      before: input.before,
      after: input.after,
      changedFiles: this.#changedFiles(input.turns),
      reason: reason === null ? null : clip(reason, REASON_CHARS),
      attentionId,
      startedAt: input.startedAt,
      at: this.#now(),
      durationMs: Math.max(0, Math.round(this.#clock() - input.started)),
    };
    const { spec: _spec, root: _root, ...rest } = receipt;
    const run: BugfixRun = { ...rest, attemptResults: rest.attemptResults.map(keptAttempt), before: rest.before && keptCheck(rest.before), after: rest.after && keptCheck(rest.after) };
    const written = updateSpecState({ file: path.join(spec.dir, "spec.json"), update: (state) => ({ ...state, bugfix: { ...state.bugfix, runs: [...(state.bugfix?.runs ?? []), run].slice(-RUNS_KEPT) } }), initial: spec.state });
    const receiptError = written.ok ? null : written.message;
    if (!written.ok) this.#options.log?.("a bugfix receipt couldn't be saved", { spec: spec.rel, stage, error: written.message });
    // Done only with the receipt saved: the reproduction passes and the suite still passes.
    if (stage === "fix" && outcome === "passed" && receiptError === null) {
      const fixed = this.#options.specs.bugfixFixed(spec.ref);
      if (!fixed.ok) this.#options.log?.("a verified fix couldn't mark the spec done", { spec: spec.rel, error: fixed.error.message });
    }
    return { receipt, receiptError };
  }

  /** "Run the task again" on a bugfix card runs the same stage again. */
  #watchCard(spec: SpecLocation, stage: BugfixStage, id: AttentionId, request: BugfixRequest): void {
    const watch = (async () => {
      const card = await this.#options.host.turns.whenResolved(id, this.#abort.signal);
      if (card?.status !== "answered" || card.answer?.optionId !== "retry") return;
      while (this.#running.has(spec.key) && !this.#abort.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 10));
      if (this.#abort.signal.aborted) return;
      const { signal: _signal, prompt: _prompt, ...rest } = request;
      const again = await (stage === "reproduce" ? this.reproduce(spec.ref, rest) : this.fix(spec.ref, rest));
      if (!again.ok) this.#options.log?.("a bugfix stage couldn't run again from its card", { spec: spec.rel, stage, error: again.error.message });
    })();
    void this.#track(watch);
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.#pending.delete(tracked));
    this.#pending.add(tracked);
    return tracked;
  }
}

/** The fix's first turn: bugfix.md is approved; fix it, and what counts as fixed. */
export function fixMessage(input: { readonly file: string; readonly sha256: string; readonly command: string; readonly pinned: readonly string[] }): string {
  const pinned = input.pinned.length === 0 ? "" : ` Its files are pinned by SHA-256: ${input.pinned.map((file) => `\`${file}\``).join(", ")}. If one of them changes or is gone when you stop, the attempt fails without running anything.`;
  return [
    `bugfix.md is approved (\`${input.file}\`, SHA-256 ${input.sha256.slice(0, 12)}, attached below). Fix the bug now: phase 2.`,
    `Make the smallest change that removes the root cause. Don't edit bugfix.md (it's approved; changing it blocks the fix) or the reproduction \`${input.command}\` and its test: it's the regression test now.${pinned}`,
    "When you stop, Mermaide runs the reproduction, which has to pass now, and the project's suite (build, tests, typecheck, lint), which has to keep passing. Only then does the bug count as fixed; the results are recorded for you.",
    "Finish with a short report: the root cause, the change, and the tests.",
  ].join("\n");
}
