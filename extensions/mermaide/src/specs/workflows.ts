// The Plan and Bug Fix workflows from the IDE (task 5.6, R3.8): the minimal commands until 5.7's
// Specs view, in the style of tasks.ts. "Execute Plan" is a Plan spec's "Approve and execute":
// plan.md is approved as the user confirmed it (its SHA-256 then) and a build session runs it.
// "Reproduce Bug" runs a Bug Fix spec's reproduction (a new spec's first turn drafts bugfix.md
// from the bug the user describes); "Fix Bug" approves bugfix.md as confirmed when it's waiting
// for approval, then runs the fix; "Stop Bug Fix" stops a run. `mermaide.bugfix` events become a
// one-line progress and a notice when a run finishes; a run that needs the user raises a `bugfix`
// card in chat. The Core does the work and checks everything (the phase, the recorded
// reproduction and its pinned files, the policy for the commands); this side only picks and shows.
// No VS Code APIs here: workflows-ui.ts supplies the pickers.
import { BUGFIX_EVENT, BugfixEvent, BugfixState, SpecActionResult, SpecList, SpecStatus, StopBugfixResult, type EventEnvelope } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import { parse, type CommandOutcome, type SpecRef, type SpecTarget, type T } from "./tasks.ts";

// ── Progress from `mermaide.bugfix` events ─────────────────────────────────────

export interface BugfixNotice {
  readonly level: "info" | "warning";
  readonly message: string;
  readonly spec: SpecRef;
}

function checkedText(event: Extract<BugfixEvent, { reason: "checked" }>, t: T): string {
  if (event.stage === "reproduce") {
    if (event.reproduction === null) return t("Bug Fix {0}: bugfix.md has no reproduction to run yet", event.id);
    return event.reproduction === "failed" ? t("Bug Fix {0}: the reproduction fails on the unfixed code", event.id) : t("Bug Fix {0}: the reproduction didn't fail ({1})", event.id, event.reproduction);
  }
  if (event.reproduction === null) return event.failedChecks.includes("reproduction") ? t("Bug Fix {0}: the reproduction's files changed", event.id) : t("Bug Fix {0}: the fix couldn't be checked", event.id);
  return event.failedChecks.length === 0 ? t("Bug Fix {0}: the reproduction and the suite pass", event.id) : t("Bug Fix {0}: checks failed ({1})", event.id, event.failedChecks.join(", "));
}

function finishedNotice(event: Extract<BugfixEvent, { reason: "finished" }>, t: T): BugfixNotice | null {
  const spec = { id: event.id, root: event.root };
  const card = event.attentionId === null ? "" : ` ${t("The card in chat says why.")}`;
  switch (event.outcome) {
    case "passed":
      return event.stage === "reproduce"
        ? { level: "info", spec, message: t("The bug of {0} is reproduced: its reproduction fails on the unfixed code. Review bugfix.md, then run Fix Bug.", event.id) }
        : { level: "info", spec, message: t("The bug of {0} is fixed: the reproduction and the suite pass.", event.id) };
    case "failed":
      return { level: "warning", spec, message: `${event.stage === "reproduce" ? t("The bug of {0} wasn't reproduced after {1} attempts.", event.id, event.attempts) : t("The fix of {0} didn't pass after {1} attempts.", event.id, event.attempts)}${card}` };
    case "blocked":
      return { level: "warning", spec, message: `${event.stage === "reproduce" ? t("The reproduction of {0} couldn't run.", event.id) : t("The fix of {0} couldn't be verified.", event.id)}${card}` };
    case "stopped":
      // The user stopped it; "Stop Bug Fix" says so itself.
      return null;
    default: {
      const _exhaustive: never = event.outcome;
      return _exhaustive;
    }
  }
}

/** Follows every Bug Fix run from the Core's events: a status line for the run that moved last (null when none runs), and a notice as each ends. */
export class BugfixProgress {
  readonly #t: T;
  readonly #onStatus: (text: string | null) => void;
  readonly #onNotice: (notice: BugfixNotice) => void;
  /** Per spec (`root/id`), its status line, in the order they last moved. */
  readonly #runs = new Map<string, string>();

  constructor(options: { readonly t: T; readonly onStatus: (text: string | null) => void; readonly onNotice: (notice: BugfixNotice) => void }) {
    this.#t = options.t;
    this.#onStatus = options.onStatus;
    this.#onNotice = options.onNotice;
  }

  handle(envelope: EventEnvelope): void {
    if (envelope.type !== BUGFIX_EVENT) return;
    const parsed = BugfixEvent.safeParse(envelope.data);
    if (!parsed.success) return;
    const event = parsed.data;
    const t = this.#t;
    const key = `${event.root}/${event.id}`;
    const move = (text: string) => {
      this.#runs.delete(key);
      this.#runs.set(key, text);
    };
    switch (event.reason) {
      case "started":
        move(event.stage === "reproduce" ? t("Bug Fix {0}: reproducing", event.id) : t("Bug Fix {0}: fixing", event.id));
        break;
      case "attempt":
        move(event.stage === "reproduce" ? t("Bug Fix {0}: reproducing, attempt {1} of {2}", event.id, event.attempt, event.maxAttempts) : t("Bug Fix {0}: fixing, attempt {1} of {2}", event.id, event.attempt, event.maxAttempts));
        break;
      case "checked":
        move(checkedText(event, t));
        break;
      case "finished": {
        this.#runs.delete(key);
        const notice = finishedNotice(event, t);
        if (notice) this.#onNotice(notice);
        break;
      }
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
    this.#onStatus([...this.#runs.values()].at(-1) ?? null);
  }
}

// ── The commands' flows ─────────────────────────────────────────────────────────

export interface WorkflowCommandPorts {
  readonly call: CoreCall;
  /** Pick one of `specs`; undefined when cancelled. */
  pickSpec(specs: readonly SpecRef[], placeholder: string): Promise<SpecRef | undefined>;
  /** Pick a Bug Fix spec, or "new" for a new one; undefined when cancelled. */
  pickBugfix(specs: readonly SpecRef[]): Promise<SpecRef | "new" | undefined>;
  /** A modal yes (true) or no; `action` is the yes button. */
  confirm(message: string, action: string): Promise<boolean>;
  /** A new Bug Fix spec's name and the bug, for its first turn; undefined when cancelled. */
  describeBug(): Promise<{ readonly name: string; readonly bug: string } | undefined>;
  /** The bug, for a Bug Fix spec whose bugfix.md isn't written yet; undefined when cancelled. */
  askBug(spec: SpecRef): Promise<string | undefined>;
}

const warn = (message: string): CommandOutcome => ({ kind: "message", level: "warning", message });
const info = (message: string): CommandOutcome => ({ kind: "message", level: "info", message });
const specParams = (spec: SpecRef) => ({ params: { id: spec.id }, query: { root: spec.root } });

interface Found {
  readonly spec: SpecRef;
  readonly status: SpecStatus;
  readonly files: readonly string[];
}

/** The workspace's specs of a workflow, with their status now. */
async function specsOf(ports: WorkflowCommandPorts, workflow: SpecStatus["workflow"]): Promise<{ readonly ok: true; readonly found: Found[] } | { readonly ok: false; readonly message: string }> {
  const listed = parse(SpecList, await ports.call("listSpecs", {}));
  if (!listed.ok) return listed;
  const found: Found[] = [];
  for (const summary of listed.value.specs) {
    const spec = { id: summary.id, root: summary.root };
    const status = parse(SpecStatus, await ports.call("getSpecStatus", specParams(spec)));
    if (status.ok && status.value.workflow === workflow) found.push({ spec, status: status.value, files: summary.files });
  }
  return { ok: true, found };
}

async function pick(ports: WorkflowCommandPorts, found: readonly Found[], placeholder: string): Promise<Found | undefined> {
  if (found.length === 1) return found[0];
  const spec = await ports.pickSpec(
    found.map((entry) => entry.spec),
    placeholder,
  );
  return spec && found.find((entry) => entry.spec.id === spec.id && entry.spec.root === spec.root);
}

/** Whether an entry is the target (every entry when there is none). */
const isTarget = (entry: Found, target: SpecTarget | undefined): boolean => !target || (entry.spec.id === target.spec.id && entry.spec.root === target.spec.root);

const documentSha = (status: SpecStatus, document: "plan" | "bugfix"): string | null => status.phases.find((phase) => phase.document === document)?.sha256 ?? null;

/** "Approve and execute" a Plan spec: plan.md as the user confirmed it, then a build session runs it. */
export async function executePlan(ports: WorkflowCommandPorts, t: T, target?: SpecTarget): Promise<CommandOutcome> {
  const listed = await specsOf(ports, "plan");
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  const plans = listed.found.filter((entry) => entry.files.includes("plan.md") && isTarget(entry, target));
  if (plans.length === 0) return info(t("No Plan spec in this workspace has a plan.md yet."));
  const chosen = await pick(ports, plans, t("The plan to approve and execute"));
  if (!chosen) return { kind: "cancelled" };
  const { spec, status } = chosen;
  const sha256 = documentSha(status, "plan");
  if (status.phase === "plan" && status.phases.some((phase) => phase.document === "plan" && phase.status === "drafting")) return info(t("The plan of {0} is still being drafted.", spec.id));
  const question = status.phase === "plan" ? t("Approve plan.md of {0} as it is now and execute it in a new build session?", spec.id) : t("Execute the approved plan.md of {0} again in a new build session?", spec.id);
  if (!(await ports.confirm(question, t("Approve and Execute")))) return { kind: "cancelled" };
  const executed = parse(SpecActionResult, await ports.call("executeSpecPlan", { ...specParams(spec), body: status.phase === "plan" && sha256 ? { sha256 } : {} }));
  if (!executed.ok) return warn(t("The plan of {0} didn't start: {1}", spec.id, executed.message));
  return info(executed.value.session ? t("Executing the plan of {0} in the session \"{1}\".", spec.id, executed.value.session.title) : t("Executing the plan of {0}.", spec.id));
}

/** Run a Bug Fix spec's reproduction; a new spec (or one without bugfix.md) starts from the bug the user describes. */
export async function reproduceBug(ports: WorkflowCommandPorts, t: T, target?: SpecTarget): Promise<CommandOutcome> {
  const listed = await specsOf(ports, "bugfix");
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  const open = listed.found.filter((entry) => entry.status.phase !== "done");
  const targeted = target ? open.find((entry) => isTarget(entry, target)) : undefined;
  if (target && !targeted) return info(t("{0} isn't a Bug Fix spec that's still open.", target.spec.id));
  const picked = targeted ? targeted.spec : open.length === 0 ? "new" : await ports.pickBugfix(open.map((entry) => entry.spec));
  if (!picked) return { kind: "cancelled" };
  let spec: SpecRef;
  let prompt: string | undefined;
  if (picked === "new") {
    const described = await ports.describeBug();
    if (!described) return { kind: "cancelled" };
    // Without a prompt: the reproduce run's first turn drafts bugfix.md from the bug.
    const created = parse(SpecActionResult, await ports.call("createSpec", { body: { name: described.name, workflow: "bugfix" } }));
    if (!created.ok) return warn(t("The Bug Fix spec wasn't created: {0}", created.message));
    spec = { id: created.value.spec.id, root: created.value.spec.root };
    prompt = described.bug;
  } else {
    spec = picked;
    const entry = open.find((candidate) => candidate.spec.id === picked.id && candidate.spec.root === picked.root);
    if (entry?.status.phase === "executing" || entry?.status.phase === "stale") {
      // The Core takes bugfix.md back for approval: the new reproduction is approved before a fix counts against it.
      const again = t("bugfix.md of {0} is approved. Reproducing the bug again takes it back for approval with the new reproduction, and a fix counts only after that. Reproduce it again?", spec.id);
      if (!(await ports.confirm(again, t("Reproduce Again")))) return { kind: "cancelled" };
    }
    if (!entry?.files.includes("bugfix.md")) {
      prompt = await ports.askBug(spec);
      if (prompt === undefined) return { kind: "cancelled" };
    }
  }
  const started = parse(BugfixState, await ports.call("reproduceBugfix", { ...specParams(spec), body: prompt ? { prompt } : {} }));
  if (!started.ok) return warn(t("The reproduction of {0} didn't start: {1}", spec.id, started.message));
  return info(t("Reproducing the bug of {0}.", spec.id));
}

/** Run a Bug Fix spec's fix: bugfix.md is approved first, as the user confirmed it, when it's waiting for approval. */
export async function fixBug(ports: WorkflowCommandPorts, t: T, target?: SpecTarget): Promise<CommandOutcome> {
  const listed = await specsOf(ports, "bugfix");
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  const waiting = listed.found.filter((entry) => (entry.status.phase === "bugfix" || entry.status.phase === "executing") && isTarget(entry, target));
  if (waiting.length === 0) return info(t("No Bug Fix spec is waiting for its fix: reproduce the bug first."));
  const chosen = await pick(ports, waiting, t("The bug to fix"));
  if (!chosen) return { kind: "cancelled" };
  const { spec, status } = chosen;
  if (status.phase === "bugfix") {
    const state = parse(BugfixState, await ports.call("getBugfix", specParams(spec)));
    if (!state.ok) return warn(t("Couldn't read the Bug Fix of {0}: {1}", spec.id, state.message));
    if (!state.value.reproduction.ready) return warn(t("bugfix.md of {0} can't be approved yet: {1}", spec.id, state.value.reproduction.problem ?? ""));
    const sha256 = documentSha(status, "bugfix");
    const question = t("Approve bugfix.md of {0} as it is now (its root cause, and the reproduction {1} that fails on the unfixed code) and fix the bug?", spec.id, state.value.reproduction.command ?? "");
    if (!(await ports.confirm(question, t("Approve and Fix")))) return { kind: "cancelled" };
    const approved = parse(SpecActionResult, await ports.call("approveSpecPhase", { params: { id: spec.id, phase: "bugfix" }, query: { root: spec.root }, body: sha256 ? { sha256 } : {} }));
    if (!approved.ok) return warn(t("bugfix.md of {0} wasn't approved: {1}", spec.id, approved.message));
  }
  const started = parse(BugfixState, await ports.call("fixBugfix", { ...specParams(spec), body: {} }));
  if (!started.ok) return warn(t("The fix of {0} didn't start: {1}", spec.id, started.message));
  return info(t("Fixing the bug of {0}.", spec.id));
}

/** Stop a Bug Fix run: the only one running, or the one picked when there are several. */
export async function stopBugFix(ports: WorkflowCommandPorts, t: T): Promise<CommandOutcome> {
  const listed = await specsOf(ports, "bugfix");
  if (!listed.ok) return warn(t("Couldn't list the specs: {0}", listed.message));
  const running: Found[] = [];
  for (const entry of listed.found) {
    const state = parse(BugfixState, await ports.call("getBugfix", specParams(entry.spec)));
    if (state.ok && state.value.running !== null) running.push(entry);
  }
  if (running.length === 0) return info(t("No Bug Fix run is running."));
  const chosen = await pick(ports, running, t("The Bug Fix run to stop"));
  if (!chosen) return { kind: "cancelled" };
  const stopped = parse(StopBugfixResult, await ports.call("stopBugfix", specParams(chosen.spec)));
  if (!stopped.ok) return warn(t("The Bug Fix run of {0} wasn't stopped: {1}", chosen.spec.id, stopped.message));
  return info(stopped.value.stopped ? t("Stopped the Bug Fix run of {0}.", chosen.spec.id) : t("The Bug Fix run of {0} had already ended.", chosen.spec.id));
}
