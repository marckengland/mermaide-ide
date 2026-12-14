// The phase state machine (design: "Spec engine: Phase state machine", R3.1–R3.3, R3.7). Pure:
// it takes a spec.json state and an action and returns the next state or why the action isn't
// valid now. The spec engine (`engine.ts`) adds what needs the file system and sessions: whether
// the current document is being drafted, is ready for review, or still has to be written.
//
// Each workflow is its documents in order, then `executing` and `done`:
//   requirements-first  requirements → design → tasks → executing → done
//   design-first        design → requirements → tasks → executing → done
//   quick               tasks (one combined document) → executing → done
//   bugfix              bugfix (reproduction and root cause) → executing (the fix) → done (the fix verified, 5.6)
//   plan                plan (the read-only plan) → executing ("Approve and execute", 5.6) → done
// Approving the current document records its SHA-256 and time and moves to the next phase. When
// an approved document no longer matches its hash, the spec is `stale` (it remembers the phase it
// left in `staleFrom`); approving the changed document again, or changing it back, returns there,
// and regenerating a later document re-approves the changed one and restarts from that document.
import type { Approval, SpecDocument, SpecPhase, SpecState, SpecWorkflow } from "./spec-state.ts";

type NonEmpty<T> = readonly [T, ...T[]];

export const WORKFLOW_DOCUMENTS: { readonly [W in SpecWorkflow]: NonEmpty<SpecDocument> } = {
  "requirements-first": ["requirements", "design", "tasks"],
  "design-first": ["design", "requirements", "tasks"],
  quick: ["tasks"],
  bugfix: ["bugfix"],
  plan: ["plan"],
};

/** The phases a workflow goes through, in order (`stale` can interrupt any of them once something is approved). */
export function workflowPhases(workflow: SpecWorkflow): readonly SpecPhase[] {
  return [...WORKFLOW_DOCUMENTS[workflow], "executing", "done"];
}

/** The agent that writes a workflow's document (task 5.2's workflow agents). */
export function phaseAgent(workflow: SpecWorkflow, document: SpecDocument): string {
  switch (document) {
    case "requirements":
      return "spec-requirements";
    case "design":
      return "spec-design";
    case "tasks":
      return workflow === "quick" ? "quick-spec" : "spec-tasks";
    case "bugfix":
      return "bugfix";
    case "plan":
      return "plan";
    default: {
      const exhaustive: never = document;
      return exhaustive;
    }
  }
}

/** The session type a workflow's phase sessions have. */
export function workflowSessionType(workflow: SpecWorkflow): "spec-feature" | "spec-quick" | "spec-bugfix" | "plan" {
  switch (workflow) {
    case "requirements-first":
    case "design-first":
      return "spec-feature";
    case "quick":
      return "spec-quick";
    case "bugfix":
      return "spec-bugfix";
    case "plan":
      return "plan";
    default: {
      const exhaustive: never = workflow;
      return exhaustive;
    }
  }
}

/** Whether a phase is one of the document phases (requirements, bugfix, plan, design, tasks). */
export function isDocumentPhase(phase: SpecPhase): phase is SpecDocument {
  return phase !== "executing" && phase !== "done" && phase !== "stale";
}

/** A new spec: its first document's phase, nothing approved. */
export function initialSpecState(workflow: SpecWorkflow): SpecState {
  const approvals = Object.fromEntries(WORKFLOW_DOCUMENTS[workflow].map((document) => [document, null]));
  return { version: 1, workflow, phase: WORKFLOW_DOCUMENTS[workflow][0], approvals };
}

/**
 * The state of a spec folder without a spec.json (a Kiro spec read in place, or a folder made by
 * hand): the last document of the workflow that exists is up for review (none: the first is to be
 * written), and nothing is approved. Approving it approves the documents before it too.
 */
export function inferredSpecState(workflow: SpecWorkflow, present: ReadonlySet<SpecDocument>): SpecState {
  const documents = WORKFLOW_DOCUMENTS[workflow];
  const last = [...documents].reverse().find((document) => present.has(document));
  return { ...initialSpecState(workflow), phase: last ?? documents[0] };
}

export type SpecAction =
  /** Start or continue a document's phase. While stale, a later document regenerates from the changed one (`current` holds its hash now). */
  | { readonly kind: "start"; readonly document: SpecDocument; readonly changed?: readonly SpecDocument[]; readonly current?: Partial<Record<SpecDocument, Approval>> }
  /**
   * Approve a document as it is now. `current` holds the hash now of the workflow's other
   * documents: earlier ones without an approval are approved with it.
   */
  | { readonly kind: "approve"; readonly document: SpecDocument; readonly approval: Approval; readonly changed?: readonly SpecDocument[]; readonly current?: Partial<Record<SpecDocument, Approval>> }
  /** Send the phase's session feedback on its draft. */
  | { readonly kind: "request_changes"; readonly document: SpecDocument }
  /** What the watcher found: approved documents that no longer match their hash, and whether every required task is completed. */
  | { readonly kind: "check"; readonly changed: readonly SpecDocument[]; readonly tasksDone: boolean }
  /**
   * "Approve and execute" a plan (R3.8): in the plan phase it approves plan.md as it is now
   * (`approval`); once approved, it runs the approved plan again. A plan changed since its
   * approval (`changed`) needs approving again first.
   */
  | { readonly kind: "execute"; readonly document: "plan"; readonly approval: Approval; readonly changed: readonly SpecDocument[] }
  /** The plan's build turn ended, or a Bug Fix's fix was verified (the reproduction and the suite pass): completed moves the spec to done. */
  | { readonly kind: "executed"; readonly completed: boolean }
  /**
   * A Bug Fix's reproduction is recorded again after bugfix.md's approval (the user changed the
   * reproduction, 5.6): back to the bugfix phase with bugfix.md unapproved, so the new reproduction
   * is approved before a fix counts against it.
   */
  | { readonly kind: "reopen"; readonly document: "bugfix" };

export type Transition = { readonly ok: true; readonly state: SpecState } | { readonly ok: false; readonly message: string };

const refuse = (message: string): Transition => ({ ok: false, message });
const list = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`);
const file = (document: SpecDocument) => `${document}.md`;

function withoutStale(state: SpecState, phase: SpecPhase): SpecState {
  const { staleFrom: _left, ...rest } = state;
  return { ...rest, phase };
}

/** The phase after a document: the workflow's next document, else executing. */
export function nextPhase(workflow: SpecWorkflow, document: SpecDocument): SpecPhase {
  const documents = WORKFLOW_DOCUMENTS[workflow];
  return documents[documents.indexOf(document) + 1] ?? "executing";
}

/** Apply an action to a spec's state. The state isn't changed in place. */
export function transition(state: SpecState, action: SpecAction): Transition {
  const documents = WORKFLOW_DOCUMENTS[state.workflow];
  if (action.kind !== "check" && action.kind !== "executed" && !documents.includes(action.document)) {
    return refuse(`The ${state.workflow} workflow has no ${action.document} phase: its documents are ${list(documents.map(file))}.`);
  }
  const where = state.phase === "stale" ? "stale" : isDocumentPhase(state.phase) ? `in its ${state.phase} phase` : state.phase;
  switch (action.kind) {
    case "start": {
      if (state.phase === action.document) return { ok: true, state };
      if (state.phase === "stale") {
        const changed = action.changed ?? [];
        const first = documents.findIndex((document) => changed.includes(document));
        const at = documents.indexOf(action.document);
        if (first < 0 || at <= first) return refuse(`The spec is stale because ${list(changed.map(file)) || "an approved document"} changed. Approve the change, or regenerate a document after it${first >= 0 && documents[first + 1] ? ` (${file(documents[first + 1] ?? action.document)})` : ""}.`);
        // Regenerating from the changed document accepts it as it is now.
        const approvals: Record<string, Approval | null> = { ...state.approvals };
        for (const document of changed) {
          const now = action.current?.[document];
          if (now) approvals[document] = now;
        }
        for (const document of documents.slice(at)) approvals[document] = null;
        return { ok: true, state: { ...withoutStale(state, action.document), approvals } };
      }
      if (isDocumentPhase(state.phase) && documents.indexOf(action.document) < documents.indexOf(state.phase)) {
        return refuse(`${file(action.document)} is already approved. Edit it to reopen it: the spec goes stale and the documents after it can be regenerated.`);
      }
      return refuse(`The spec is ${where}, so the ${action.document} phase can't start${isDocumentPhase(state.phase) ? `: ${file(state.phase)} needs approval first` : ""}.`);
    }
    case "approve": {
      if (state.phase === action.document) {
        const approvals: Record<string, Approval | null> = { ...state.approvals };
        // Earlier documents without an approval (a spec read in place from Kiro) are approved with it.
        for (const document of documents.slice(0, documents.indexOf(action.document))) {
          const now = action.current?.[document];
          if (!approvals[document] && now) approvals[document] = now;
        }
        approvals[action.document] = action.approval;
        return { ok: true, state: { ...state, phase: nextPhase(state.workflow, action.document), approvals } };
      }
      if (state.phase === "stale") {
        const changed = action.changed ?? [];
        if (!changed.includes(action.document)) return refuse(`${file(action.document)} hasn't changed since it was approved; the spec is stale because ${list(changed.map(file)) || "an approved document"} changed.`);
        const approvals = { ...state.approvals, [action.document]: action.approval };
        const remaining = changed.filter((document) => document !== action.document);
        return { ok: true, state: remaining.length > 0 ? { ...state, approvals } : { ...withoutStale(state, state.staleFrom ?? "executing"), approvals } };
      }
      return refuse(isDocumentPhase(state.phase) ? `The spec is in its ${state.phase} phase: ${file(state.phase)} is the document to approve.` : `The spec is ${where}: there's no document waiting for approval.`);
    }
    case "request_changes": {
      if (state.phase === action.document) return { ok: true, state };
      return refuse(isDocumentPhase(state.phase) ? `The spec is in its ${state.phase} phase: changes can be requested on ${file(state.phase)} only.` : `The spec is ${where}: there's no draft to request changes on.`);
    }
    case "check": {
      let next: SpecState = state;
      if (action.changed.length > 0 && state.phase !== "stale") next = { ...state, phase: "stale", staleFrom: state.phase };
      else if (action.changed.length === 0 && state.phase === "stale") next = withoutStale(state, state.staleFrom ?? "executing");
      if (documents.includes("tasks")) {
        if (next.phase === "executing" && action.tasksDone) next = { ...next, phase: "done" };
        else if (next.phase === "done" && !action.tasksDone) next = { ...next, phase: "executing" };
      }
      return { ok: true, state: next };
    }
    case "execute": {
      if (state.phase === "plan") return { ok: true, state: { ...state, phase: "executing", approvals: { ...state.approvals, plan: action.approval } } };
      if (state.phase === "stale" || action.changed.includes("plan")) return refuse("plan.md changed since it was approved: review it and approve it again before it's executed.");
      if ((state.phase === "executing" || state.phase === "done") && state.approvals.plan) return { ok: true, state: { ...state, phase: "executing" } };
      return refuse(`The spec is ${where}, so its plan can't be executed.`);
    }
    case "executed": {
      if ((state.workflow === "plan" || state.workflow === "bugfix") && state.phase === "executing" && action.completed) return { ok: true, state: { ...state, phase: "done" } };
      return { ok: true, state };
    }
    case "reopen": {
      if (state.phase === "bugfix") return { ok: true, state };
      if (state.phase === "executing" || state.phase === "stale") return { ok: true, state: { ...withoutStale(state, "bugfix"), approvals: { ...state.approvals, bugfix: null } } };
      return refuse(`The spec is ${where}, so its reproduction can't be recorded again.`);
    }
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}
