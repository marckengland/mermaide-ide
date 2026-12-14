// Running spec tasks from the IDE (task 5.5, R3.4–R3.6, R15.4): the minimal commands to use the
// Core's task runner until 5.7's Specs view. "Run Task", "Run All Tasks", and "Stop Task Run" call
// the spec task routes; `mermaide.task` events become a one-line progress and a notice when a
// task finishes; "Show Task Receipt" renders a receipt as markdown; "Offer Property Tests" lists
// the criteria that describe a property and adds the chosen ones' `[ ]*` tasks. The Core does the
// work and checks everything (the spec's phase, the task id, the policy for the verifier's
// commands); this side only picks and shows. No VS Code APIs here: ui.ts supplies the pickers.
import {
  AddPropertyTestsResult,
  PropertyTestOfferList,
  SpecContent,
  SpecList,
  SpecIdSchema,
  SpecRoot,
  SpecRunState,
  StopSpecRunResult,
  TASK_EVENT,
  TaskEvent,
  TaskReceiptList,
  type EventEnvelope,
  type PropertyTestOffer,
  type SpecSummary,
  type TaskCheck,
  type TaskReceipt,
} from "@mermaide/protocol";
import { z } from "zod";
import type { CallResult, CoreCall } from "../chat/store.ts";

export type T = (message: string, ...args: (string | number)[]) => string;
export type SpecRef = Pick<SpecSummary, "id" | "root">;

/** A spec (and a task of it) a command runs on without picking: a Specs view node passed as the command's argument. */
export interface SpecTarget {
  readonly spec: SpecRef;
  readonly task?: string;
}
const TargetArgument = z.object({ spec: z.object({ id: SpecIdSchema, root: SpecRoot }), task: z.object({ id: z.string() }).optional() });

/** The target in a command's argument (a Specs view node); undefined from the palette or an editor title (a Uri). */
export function specTarget(argument: unknown): SpecTarget | undefined {
  const parsed = TargetArgument.safeParse(argument);
  if (!parsed.success) return undefined;
  const { spec, task } = parsed.data;
  return task ? { spec, task: task.id } : { spec };
}

/** A task line of tasks.md, for the picker: `- [ ] 1.1 Title`, `- [x]*` (optional), `- [-]` (in progress). */
export interface TaskLine {
  readonly id: string;
  readonly title: string;
  readonly status: "open" | "in_progress" | "done";
  readonly optional: boolean;
  readonly depth: number;
  /** Its 0-based line in tasks.md. */
  readonly line: number;
  /** The criterion ids of its own `_Requirements:_` line (none inherited). */
  readonly requirements: readonly string[];
}

const TASK_LINE = /^(\s*)- \[([ xX~-])\](\*)?\s+(\d+(?:\.\d+)*[a-z]?)\.?\s+(.+?)\s*$/;
const REQUIREMENTS_LINE = /^\s*-\s*_Requirements?:\s*([^_]*)_/i;

/** The task lines of tasks.md in order. Only for picking and the editor's lenses: the Core parses tasks.md itself. */
export function taskLines(text: string): TaskLine[] {
  const lines: TaskLine[] = [];
  let fence = false;
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const refs = REQUIREMENTS_LINE.exec(line);
    const last = lines.at(-1);
    if (refs && last) {
      lines[lines.length - 1] = { ...last, requirements: [...last.requirements, ...(refs[1] ?? "").split(/[,\s]+/).filter((id) => /^\d+(?:\.\d+)*$/.test(id))] };
      return;
    }
    const match = TASK_LINE.exec(line);
    if (!match) return;
    const [, indent = "", mark = " ", star, id = "", title = ""] = match;
    lines.push({ id, title, status: mark === " " ? "open" : mark === "x" || mark === "X" ? "done" : "in_progress", optional: star === "*", depth: Math.floor(indent.replace(/\t/g, "  ").length / 2), line: index, requirements: [] });
  });
  return lines;
}

// ── Progress from `mermaide.task` events ─────────────────────────────────────────

export interface TaskNotice {
  readonly level: "info" | "warning";
  readonly message: string;
  readonly spec: SpecRef;
  /** The task whose receipt the notice can open, or null. */
  readonly task: string | null;
}

function verificationText(event: Extract<TaskEvent, { reason: "verified" }>, t: T): string {
  switch (event.verification) {
    case "passed":
      return t("Spec {0}, task {1}: verified", event.id, event.task);
    case "failed":
      return t("Spec {0}, task {1}: checks failed ({2})", event.id, event.task, event.failedChecks.join(", "));
    case "blocked":
      return t("Spec {0}, task {1}: couldn't be verified", event.id, event.task);
    case "skipped":
      return t("Spec {0}, task {1}: no checks ran", event.id, event.task);
    case "stopped":
      return t("Spec {0}, task {1}: stopping", event.id, event.task);
    default: {
      const _exhaustive: never = event.verification;
      return _exhaustive;
    }
  }
}

function finishedNotice(event: Extract<TaskEvent, { reason: "finished" }>, t: T): TaskNotice | null {
  const spec = { id: event.id, root: event.root };
  switch (event.outcome) {
    case "passed":
      return { level: "info", spec, task: event.task, message: t("Task {0} of {1} passed verification.", event.task, event.id) };
    case "failed":
      return { level: "warning", spec, task: event.task, message: t("Task {0} of {1} failed verification after {2} attempts.", event.task, event.id, event.attempts) };
    case "blocked":
      return { level: "warning", spec, task: event.task, message: t("Task {0} of {1} couldn't run or be verified.", event.task, event.id) };
    case "stopped":
      // The user stopped it; "Stop Task Run" says so itself.
      return null;
    default: {
      const _exhaustive: never = event.outcome;
      return _exhaustive;
    }
  }
}

/**
 * Follows every spec's task run from the Core's events: a status line for the run that moved last
 * (null when none runs), and a notice as each task finishes and when "Run all" ends.
 */
export class TaskProgress {
  readonly #t: T;
  readonly #onStatus: (text: string | null) => void;
  readonly #onNotice: (notice: TaskNotice) => void;
  /** Per run (`root/id`): its mode, the last attempt's maximum, and its status line, in the order they last moved. */
  readonly #runs = new Map<string, { mode: "task" | "all"; maxAttempts: number | null; text: string }>();

  constructor(options: { readonly t: T; readonly onStatus: (text: string | null) => void; readonly onNotice: (notice: TaskNotice) => void }) {
    this.#t = options.t;
    this.#onStatus = options.onStatus;
    this.#onNotice = options.onNotice;
  }

  handle(envelope: EventEnvelope): void {
    if (envelope.type !== TASK_EVENT) return;
    const parsed = TaskEvent.safeParse(envelope.data);
    if (!parsed.success) return;
    const event = parsed.data;
    const t = this.#t;
    const key = `${event.root}/${event.id}`;
    const run = this.#runs.get(key);
    const move = (text: string, mode: "task" | "all" = run?.mode ?? "task", maxAttempts: number | null = run?.maxAttempts ?? null) => {
      this.#runs.delete(key);
      this.#runs.set(key, { mode, maxAttempts, text });
    };
    switch (event.reason) {
      case "started":
        move(event.model ? t("Spec {0}, task {1}: starting with {2}", event.id, event.task, event.model) : t("Spec {0}, task {1}: starting", event.id, event.task), event.mode, null);
        break;
      case "attempt":
        move(t("Spec {0}, task {1}: attempt {2} of {3}", event.id, event.task, event.attempt, event.maxAttempts), run?.mode, event.maxAttempts);
        break;
      case "verified":
        move(verificationText(event, t));
        break;
      case "finished": {
        const notice = finishedNotice(event, t);
        if (notice) this.#onNotice(notice);
        move(t("Spec {0}, task {1}: done", event.id, event.task));
        break;
      }
      case "stopped":
        this.#runs.delete(key);
        break;
      case "ended":
        this.#runs.delete(key);
        // One task's end is its `finished` notice; "Run all" gets one for the whole run.
        if (run?.mode === "all") {
          const spec = { id: event.id, root: event.root };
          this.#onNotice(
            event.outcome === "done"
              ? { level: "info", spec, task: null, message: t("Run All Tasks for {0} is done.", event.id) }
              : { level: "warning", spec, task: event.failedTask, message: event.failedTask ? t("Run All Tasks for {0} stopped at task {1}.", event.id, event.failedTask) : t("Run All Tasks for {0} stopped at a task that didn't pass.", event.id) },
          );
        }
        break;
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
    this.#onStatus([...this.#runs.values()].at(-1)?.text ?? null);
  }
}

// ── The receipt as markdown ─────────────────────────────────────────────────────

/** Text in a markdown paragraph or table cell: no HTML, no table breaks, no line breaks. */
export function inline(text: string): string {
  return text.replace(/[\\`*_[\]<>|&#]/g, (char) => `\\${char}`).replace(/\r?\n/g, " ");
}

/** Code in a table cell: backticks around it that its own backticks can't close. */
function code(text: string): string {
  const one = text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  const longest = Math.max(0, ...[...one.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${one} ${fence}`;
}

/** A fenced block its content can't close. */
function block(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text.replace(/\s+$/, "")}\n${fence}`;
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}

export function outcomeLabel(outcome: TaskReceipt["outcome"], t: T): string {
  switch (outcome) {
    case "passed":
      return t("passed");
    case "failed":
      return t("failed");
    case "blocked":
      return t("blocked");
    case "stopped":
      return t("stopped");
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function checkStatusLabel(status: TaskCheck["status"], t: T): string {
  switch (status) {
    case "passed":
      return t("passed");
    case "failed":
      return t("failed");
    case "timeout":
      return t("timed out");
    case "denied":
      return t("denied by the permission policy");
    case "error":
      return t("couldn't start");
    case "skipped":
      return t("skipped");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function modelLine(receipt: TaskReceipt, t: T): string {
  const model = receipt.model ? code(receipt.model) : t("the session's default");
  switch (receipt.modelSource) {
    case "request":
      return t("{0}, as the run asked", model);
    case "role":
      return t("{0}, from the task's {1} role", model, code(receipt.role ?? ""));
    case "default":
      return t("{0}, from the default role", model);
    case "none":
      return model;
    default: {
      const _exhaustive: never = receipt.modelSource;
      return _exhaustive;
    }
  }
}

/** A task receipt (R15.4) as a markdown document: what ran, with which model, each attempt's checks, and what changed. */
export function receiptMarkdown(receipt: TaskReceipt, t: T): string {
  const out: string[] = [];
  out.push(`# ${t("Task {0}: {1}", receipt.task, inline(receipt.title))}`, "");
  out.push(`- ${t("Spec: {0} ({1})", inline(receipt.spec), inline(receipt.root))}`);
  out.push(`- ${t("Outcome: {0}", `**${outcomeLabel(receipt.outcome, t)}**`)}`);
  out.push(`- ${t("Model: {0}", modelLine(receipt, t))}`);
  out.push(`- ${t("Attempts: {0} of {1}", receipt.attempts, receipt.maxAttempts)}`);
  out.push(`- ${t("Started {0}, took {1} s", receipt.startedAt, seconds(receipt.durationMs))}`);
  out.push(`- ${t("Session: {0}", code(receipt.sessionId))}`);
  if (receipt.reason) out.push(`- ${t("Why: {0}", inline(receipt.reason))}`);
  const pre = receipt.hooks.pre;
  out.push(`- ${pre.decision === "block" ? t("PreTaskExec blocked it: {0}", inline(pre.reason ?? "")) : pre.hooks.length > 0 ? t("PreTaskExec hooks: {0}", pre.hooks.map(inline).join(", ")) : t("PreTaskExec: no hooks")}`);
  const post = receipt.hooks.post;
  if (post) out.push(`- ${post.fired.length > 0 ? t("PostTaskExec hooks: {0}", post.fired.map(inline).join(", ")) : t("PostTaskExec: no hooks")}`);
  out.push("", `## ${t("Changed files")}`, "");
  if (receipt.changedFiles.length === 0) out.push(t("None."));
  for (const file of receipt.changedFiles) out.push(`- ${code(file)}`);
  for (const attempt of receipt.attemptResults) {
    out.push("", `## ${t("Attempt {0}", attempt.attempt)}`, "");
    out.push(t("Turn: {0}. Verification: {1}. Took {2} s.", attempt.turn, attempt.verification ?? t("none"), seconds(attempt.durationMs)));
    if (attempt.checks.length === 0) continue;
    out.push("", `| ${t("Check")} | ${t("Command")} | ${t("Result")} | ${t("Exit code")} | ${t("Seconds")} | ${t("Sandboxed")} |`, "| --- | --- | --- | --- | --- | --- |");
    for (const check of attempt.checks) {
      const scope = check.scope === "linked" ? t("{0} (linked tests)", check.name) : check.name;
      out.push(`| ${scope} | ${check.command ? code(check.command) : ""} | ${checkStatusLabel(check.status, t)} | ${check.exitCode ?? ""} | ${seconds(check.durationMs)} | ${check.sandboxed ? t("yes") : t("no")} |`);
    }
    for (const check of attempt.checks) {
      if (check.status === "passed" || check.status === "skipped" || check.output.trim() === "") continue;
      out.push("", `### ${t("{0} output", check.name)}`, "", block(check.output));
    }
  }
  return `${out.join("\n")}\n`;
}

// ── The commands' flows ─────────────────────────────────────────────────────────

export interface TaskCommandPorts {
  readonly call: CoreCall;
  /** Pick one of `specs`; undefined when cancelled. */
  pickSpec(specs: readonly SpecRef[], placeholder: string): Promise<SpecRef | undefined>;
  pickTask(tasks: readonly TaskLine[]): Promise<TaskLine | undefined>;
  /** Newest first. */
  pickReceipt(receipts: readonly TaskReceipt[]): Promise<TaskReceipt | undefined>;
  /** Any number of them; undefined or empty when cancelled. */
  pickOffers(offers: readonly PropertyTestOffer[]): Promise<readonly PropertyTestOffer[] | undefined>;
}

export type CommandOutcome =
  | { readonly kind: "cancelled" }
  /** Something to tell the user; `level` says how. */
  | { readonly kind: "message"; readonly level: "info" | "warning"; readonly message: string }
  | { readonly kind: "receipt"; readonly receipt: TaskReceipt; readonly markdown: string };

export type Parsed<S extends z.ZodType> = { readonly ok: true; readonly value: z.infer<S> } | { readonly ok: false; readonly message: string };

export function parse<S extends z.ZodType>(schema: S, result: CallResult): Parsed<S> {
  if (!result.ok) return { ok: false, message: result.error.message };
  const parsed = schema.safeParse(result.value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, message: parsed.error.message };
}

const warn = (message: string): CommandOutcome => ({ kind: "message", level: "warning", message });
const info = (message: string): CommandOutcome => ({ kind: "message", level: "info", message });

/** The workspace's specs with a tasks.md. */
async function specsWithTasks(ports: TaskCommandPorts): Promise<Parsed<typeof SpecList>> {
  const listed = parse(SpecList, await ports.call("listSpecs", {}));
  return listed.ok ? { ok: true, value: { specs: listed.value.specs.filter((spec) => spec.files.includes("tasks.md")) } } : listed;
}

async function chooseSpec(ports: TaskCommandPorts, t: T, placeholder: string, target?: SpecTarget): Promise<SpecRef | CommandOutcome> {
  if (target) return target.spec;
  const listed = await specsWithTasks(ports);
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  if (listed.value.specs.length === 0) return info(t("No spec in this workspace has a tasks.md yet."));
  const spec = listed.value.specs.length === 1 ? listed.value.specs[0] : await ports.pickSpec(listed.value.specs, placeholder);
  return spec ? { id: spec.id, root: spec.root } : { kind: "cancelled" };
}

const isOutcome = (value: SpecRef | CommandOutcome): value is CommandOutcome => "kind" in value;
const specParams = (spec: SpecRef) => ({ params: { id: spec.id }, query: { root: spec.root } });

/** What a started run says: nothing more when it started cleanly, else why the order isn't as written. */
function started(run: SpecRunState, t: T, message: string): CommandOutcome {
  return run.graphProblem ? warn(t("{0} The Task Dependency Graph wasn't read as written: {1}", message, run.graphProblem)) : info(message);
}

export async function runTask(ports: TaskCommandPorts, t: T, target?: SpecTarget, execution?: { readonly model: string; readonly started?: (spec: SpecRef, task: string, run: SpecRunState) => Promise<void> }): Promise<CommandOutcome> {
  const spec = await chooseSpec(ports, t, t("The spec whose task to run"), target);
  if (isOutcome(spec)) return spec;
  const content = parse(SpecContent, await ports.call("getSpec", specParams(spec)));
  if (!content.ok) return warn(t("Couldn't read the tasks of {0}: {1}", spec.id, content.message));
  const lines = taskLines(content.value.files.find((file) => file.name === "tasks.md")?.text ?? "");
  const named = target?.task === undefined ? undefined : lines.find((line) => line.id === target.task);
  if (target?.task !== undefined && !named) return warn(t("Task {0} isn't in the tasks.md of {1}.", target.task, spec.id));
  const tasks = lines.filter((task) => task.status !== "done");
  if (!named && tasks.length === 0) return info(t("Every task of {0} is completed.", spec.id));
  const task = named ?? (await ports.pickTask(tasks));
  if (!task) return { kind: "cancelled" };
  const run = parse(SpecRunState, await ports.call("runSpecTask", { params: { id: spec.id, task: task.id }, query: { root: spec.root }, body: execution ? { model: execution.model } : {} }));
  if (!run.ok) return warn(t("Task {0} of {1} didn't start: {2}", task.id, spec.id, run.message));
  await execution?.started?.(spec, task.id, run.value);
  return started(run.value, t, t("Running task {0} of {1}.", task.id, spec.id));
}

export async function runAllTasks(ports: TaskCommandPorts, t: T, target?: SpecTarget): Promise<CommandOutcome> {
  const spec = await chooseSpec(ports, t, t("The spec whose tasks to run"), target);
  if (isOutcome(spec)) return spec;
  const run = parse(SpecRunState, await ports.call("runAllSpecTasks", { ...specParams(spec), body: {} }));
  if (!run.ok) return warn(t("The tasks of {0} didn't start: {1}", spec.id, run.message));
  if (run.value.mode === null) return info(t("Every required task of {0} is completed.", spec.id));
  return started(run.value, t, t("Running {0} tasks of {1}, one at a time.", run.value.queue.length, spec.id));
}

/** Stop a run: the only one running, or the one picked when there are several. */
export async function stopTaskRun(ports: TaskCommandPorts, t: T): Promise<CommandOutcome> {
  const listed = await specsWithTasks(ports);
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  const running: SpecRef[] = [];
  for (const spec of listed.value.specs) {
    const run = parse(SpecRunState, await ports.call("getSpecRun", specParams(spec)));
    if (run.ok && run.value.mode !== null) running.push({ id: spec.id, root: spec.root });
  }
  if (running.length === 0) return info(t("No spec task run is running."));
  const spec = running.length === 1 ? running[0] : await ports.pickSpec(running, t("The spec whose task run to stop"));
  if (!spec) return { kind: "cancelled" };
  const stopped = parse(StopSpecRunResult, await ports.call("stopSpecTasks", specParams(spec)));
  if (!stopped.ok) return warn(t("The task run of {0} wasn't stopped: {1}", spec.id, stopped.message));
  return info(stopped.value.stopped ? t("Stopped the task run of {0}.", spec.id) : t("The task run of {0} had already ended.", spec.id));
}

/** Show a receipt: of `task` in `spec` when given (a notice's), else picked. */
export async function showTaskReceipt(ports: TaskCommandPorts, t: T, target?: { readonly spec: SpecRef; readonly task: string | null }): Promise<CommandOutcome> {
  const spec = target?.spec ?? (await chooseSpec(ports, t, t("The spec whose receipt to show")));
  if (isOutcome(spec)) return spec;
  const listed = parse(TaskReceiptList, await ports.call("listTaskReceipts", { params: { id: spec.id }, query: { root: spec.root, ...(target?.task ? { task: target.task } : {}) } }));
  if (!listed.ok) return warn(t("Couldn't read the receipts of {0}: {1}", spec.id, listed.message));
  const receipts = [...listed.value.receipts].reverse();
  if (receipts.length === 0) return info(t("No task of {0} has run yet.", spec.id));
  const receipt = target?.task ? receipts[0] : await ports.pickReceipt(receipts);
  if (!receipt) return { kind: "cancelled" };
  return { kind: "receipt", receipt, markdown: receiptMarkdown(receipt, t) };
}

export async function offerPropertyTests(ports: TaskCommandPorts, t: T, target?: SpecTarget): Promise<CommandOutcome> {
  const spec = await chooseSpec(ports, t, t("The spec to offer property tests for"), target);
  if (isOutcome(spec)) return spec;
  const offers = parse(PropertyTestOfferList, await ports.call("listPropertyTestOffers", specParams(spec)));
  if (!offers.ok) return warn(t("Couldn't read the property-test offers of {0}: {1}", spec.id, offers.message));
  if (offers.value.offers.length === 0) return info(t("No acceptance criterion of {0} describes a property without a property-test task.", spec.id));
  const chosen = await ports.pickOffers(offers.value.offers);
  if (!chosen || chosen.length === 0) return { kind: "cancelled" };
  const added = parse(AddPropertyTestsResult, await ports.call("addPropertyTests", { ...specParams(spec), body: { criteria: chosen.map((offer) => offer.criterion) } }));
  if (!added.ok) return warn(t("The property-test tasks weren't added: {0}", added.message));
  const tasks = added.value.added.map((entry) => entry.task).join(", ");
  return info(added.value.added.length === 1 ? t("Added property-test task {0} to {1}.", tasks, spec.id) : t("Added property-test tasks {0} to {1}.", tasks, spec.id));
}
