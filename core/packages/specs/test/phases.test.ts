// Task 5.3: the phase state machine for every workflow (R3.1–R3.3, R3.7): the order of phases,
// valid and invalid transitions, approvals, staleness and the ways out of it, and the state of
// a spec folder without spec.json (a Kiro spec read in place).
import { describe, expect, it } from "vitest";
import { schemaIssues } from "@mermaide/config";
import { initialSpecState, inferredSpecState, phaseAgent, SPEC_WORKFLOWS, transition, WORKFLOW_DOCUMENTS, workflowPhases, workflowSessionType, type Approval, type SpecAction, type SpecDocument, type SpecState } from "../src/index.ts";

const approval = (n: number): Approval => ({ sha256: String(n).repeat(64), at: `2026-09-28T12:00:0${n}.000Z` });

function apply(state: SpecState, action: SpecAction): SpecState {
  const result = transition(state, action);
  if (!result.ok) throw new Error(result.message);
  expect(schemaIssues("spec", result.state)).toEqual([]);
  return result.state;
}
const refused = (state: SpecState, action: SpecAction): string => {
  const result = transition(state, action);
  if (result.ok) throw new Error(`expected ${action.kind} to be refused in ${state.phase}`);
  return result.message;
};

/** Approve every document in order, checking the phase after each. */
function approveAll(state: SpecState): SpecState {
  let next = state;
  WORKFLOW_DOCUMENTS[state.workflow].forEach((document, index) => {
    expect(next.phase).toBe(document);
    next = apply(next, { kind: "start", document });
    next = apply(next, { kind: "request_changes", document });
    next = apply(next, { kind: "approve", document, approval: approval(index + 1) });
    expect(next.approvals[document]).toEqual(approval(index + 1));
  });
  return next;
}

describe("Plan's Approve and execute (5.6, R3.8)", () => {
  const plan = (phase: SpecState["phase"], extra: Partial<SpecState> = {}): SpecState => ({ ...initialSpecState("plan"), phase, ...extra });
  const execute = (changed: SpecDocument[] = [], n = 1): SpecAction => ({ kind: "execute", document: "plan", approval: approval(n), changed });

  it("approves the plan in its review and executes it; done when the build turn completes", () => {
    const executing = apply(plan("plan"), execute());
    expect(executing).toMatchObject({ phase: "executing", approvals: { plan: approval(1) } });
    expect(apply(executing, { kind: "executed", completed: false }).phase).toBe("executing");
    const done = apply(executing, { kind: "executed", completed: true });
    expect(done.phase).toBe("done");
    // Once approved, it runs again with the approval it has.
    expect(apply(done, execute([], 2))).toMatchObject({ phase: "executing", approvals: { plan: approval(1) } });
  });

  it("refuses an edited plan until it's approved again, and every other workflow", () => {
    const approved = plan("executing", { approvals: { plan: approval(1) } });
    expect(refused(approved, execute(["plan"]))).toContain("approve it again");
    expect(refused(plan("stale", { approvals: { plan: approval(1) }, staleFrom: "done" }), execute(["plan"]))).toContain("approve it again");
    expect(refused(plan("executing"), execute())).toContain("can't be executed");
    for (const workflow of SPEC_WORKFLOWS.filter((name) => name !== "plan")) {
      expect(refused(initialSpecState(workflow), execute())).toContain(`The ${workflow} workflow has no plan phase`);
      const running = { ...initialSpecState(workflow), phase: "executing" as const };
      // A Bug Fix is done by its verified fix (5.6); the task workflows only by their tasks.
      expect(apply(running, { kind: "executed", completed: true }).phase).toBe(workflow === "bugfix" ? "done" : "executing");
      expect(apply(running, { kind: "executed", completed: false }).phase).toBe("executing");
    }
  });
});

describe("A Bug Fix's reproduction recorded again (5.6, R3.8)", () => {
  const reopen: SpecAction = { kind: "reopen", document: "bugfix" };
  const bugfix = (phase: SpecState["phase"], extra: Partial<SpecState> = {}): SpecState => ({ ...initialSpecState("bugfix"), phase, ...extra });

  it("takes an approved, unfixed spec back to the bugfix phase with bugfix.md unapproved", () => {
    expect(apply(bugfix("executing", { approvals: { bugfix: approval(1) } }), reopen)).toEqual({ ...initialSpecState("bugfix"), phase: "bugfix", approvals: { bugfix: null } });
    expect(apply(bugfix("stale", { approvals: { bugfix: approval(1) }, staleFrom: "executing" }), reopen)).toEqual({ ...initialSpecState("bugfix"), phase: "bugfix", approvals: { bugfix: null } });
    expect(apply(bugfix("bugfix"), reopen)).toEqual(bugfix("bugfix"));
    expect(refused(bugfix("done", { approvals: { bugfix: approval(1) } }), reopen)).toContain("can't be recorded again");
    expect(refused(initialSpecState("plan"), reopen)).toContain("The plan workflow has no bugfix phase");
  });
});

describe("Quick Spec (5.6, R3.8)", () => {
  it("is one combined tasks.md: its only phase, then executing, done by its tasks, stale on an edit", () => {
    const initial = initialSpecState("quick");
    expect(initial).toMatchObject({ phase: "tasks", approvals: { tasks: null } });
    expect(Object.keys(initial.approvals)).toEqual(["tasks"]);
    for (const document of ["requirements", "design", "bugfix", "plan"] as const) expect(refused(initial, { kind: "start", document })).toContain("its documents are tasks.md");
    const executing = apply(initial, { kind: "approve", document: "tasks", approval: approval(1) });
    expect(executing.phase).toBe("executing");
    expect(apply(executing, { kind: "check", changed: [], tasksDone: true }).phase).toBe("done");
    const stale = apply(executing, { kind: "check", changed: ["tasks"], tasksDone: false });
    expect(stale).toMatchObject({ phase: "stale", staleFrom: "executing" });
    // Nothing after tasks.md to regenerate: approving the edit is the way back.
    expect(refused(stale, { kind: "start", document: "tasks", changed: ["tasks"] })).toContain("regenerate a document after it");
    expect(apply(stale, { kind: "approve", document: "tasks", approval: approval(2), changed: ["tasks"] })).toMatchObject({ phase: "executing", approvals: { tasks: approval(2) } });
  });
});

describe("workflows", () => {
  it("has its documents in order, then executing and done", () => {
    expect(workflowPhases("requirements-first")).toEqual(["requirements", "design", "tasks", "executing", "done"]);
    expect(workflowPhases("design-first")).toEqual(["design", "requirements", "tasks", "executing", "done"]);
    expect(workflowPhases("quick")).toEqual(["tasks", "executing", "done"]);
    expect(workflowPhases("bugfix")).toEqual(["bugfix", "executing", "done"]);
    expect(workflowPhases("plan")).toEqual(["plan", "executing", "done"]);
  });

  it("runs each document's phase as its workflow agent, in a session of the workflow's type", () => {
    expect(WORKFLOW_DOCUMENTS["requirements-first"].map((document) => phaseAgent("requirements-first", document))).toEqual(["spec-requirements", "spec-design", "spec-tasks"]);
    expect(phaseAgent("quick", "tasks")).toBe("quick-spec");
    expect(phaseAgent("bugfix", "bugfix")).toBe("bugfix");
    expect(phaseAgent("plan", "plan")).toBe("plan");
    expect(SPEC_WORKFLOWS.map(workflowSessionType)).toEqual(["spec-feature", "spec-feature", "spec-quick", "spec-bugfix", "plan"]);
  });

  for (const workflow of SPEC_WORKFLOWS) {
    it(`${workflow}: goes through every document to executing, and done when the tasks are`, () => {
      const initial = initialSpecState(workflow);
      expect(schemaIssues("spec", initial)).toEqual([]);
      expect(initial.phase).toBe(WORKFLOW_DOCUMENTS[workflow][0]);
      expect(Object.values(initial.approvals).every((value) => value === null)).toBe(true);
      const executing = approveAll(initial);
      expect(executing.phase).toBe("executing");
      const checked = apply(executing, { kind: "check", changed: [], tasksDone: true });
      // Only a workflow with tasks.md finishes by its tasks; Bug Fix and Plan finish by their run (5.6).
      expect(checked.phase).toBe(WORKFLOW_DOCUMENTS[workflow].includes("tasks") ? "done" : "executing");
      if (checked.phase === "done") expect(apply(checked, { kind: "check", changed: [], tasksDone: false }).phase).toBe("executing");
    });

    it(`${workflow}: refuses documents it doesn't have and phases out of order`, () => {
      const initial = initialSpecState(workflow);
      const missing = (["requirements", "bugfix", "plan", "design", "tasks"] as const).filter((document) => !WORKFLOW_DOCUMENTS[workflow].includes(document));
      for (const document of missing) {
        for (const kind of ["start", "request_changes"] as const) expect(refused(initial, { kind, document })).toContain(`The ${workflow} workflow has no ${document} phase`);
        expect(refused(initial, { kind: "approve", document, approval: approval(1) })).toContain("has no");
      }
      const [first, second] = WORKFLOW_DOCUMENTS[workflow];
      if (second) {
        expect(refused(initial, { kind: "start", document: second })).toContain(`${first}.md needs approval first`);
        expect(refused(initial, { kind: "approve", document: second, approval: approval(1) })).toContain(`${first}.md is the document to approve`);
        expect(refused(initial, { kind: "request_changes", document: second })).toContain(`changes can be requested on ${first}.md only`);
        const moved = apply(initial, { kind: "approve", document: first, approval: approval(1) });
        expect(refused(moved, { kind: "start", document: first })).toContain(`${first}.md is already approved`);
        expect(refused(moved, { kind: "approve", document: first, approval: approval(2) })).toContain(`${second}.md is the document to approve`);
      }
      const executing = approveAll(initial);
      expect(refused(executing, { kind: "approve", document: first, approval: approval(9) })).toContain("there's no document waiting for approval");
      expect(refused(executing, { kind: "request_changes", document: first })).toContain("there's no draft to request changes on");
    });
  }
});

describe("staleness", () => {
  const executing = approveAll(initialSpecState("requirements-first"));

  it("goes stale when an approved document changes, and back when it matches again", () => {
    const stale = apply(executing, { kind: "check", changed: ["requirements"], tasksDone: false });
    expect(stale).toMatchObject({ phase: "stale", staleFrom: "executing" });
    expect(apply(stale, { kind: "check", changed: ["requirements"], tasksDone: false })).toEqual(stale);
    const back = apply(stale, { kind: "check", changed: [], tasksDone: false });
    expect(back.phase).toBe("executing");
    expect(back).not.toHaveProperty("staleFrom");
    // A spec mid-way goes stale too, and returns to its phase.
    const inDesign = apply(initialSpecState("requirements-first"), { kind: "approve", document: "requirements", approval: approval(1) });
    expect(apply(apply(inDesign, { kind: "check", changed: ["requirements"], tasksDone: false }), { kind: "check", changed: [], tasksDone: false }).phase).toBe("design");
  });

  it("approving the changed document again records its new hash and returns to where it was", () => {
    const stale = apply(executing, { kind: "check", changed: ["requirements", "design"], tasksDone: false });
    expect(refused(stale, { kind: "approve", document: "tasks", approval: approval(7), changed: ["requirements", "design"] })).toContain("tasks.md hasn't changed since it was approved");
    const one = apply(stale, { kind: "approve", document: "requirements", approval: approval(7), changed: ["requirements", "design"] });
    expect(one).toMatchObject({ phase: "stale", approvals: { requirements: approval(7) } });
    const both = apply(one, { kind: "approve", document: "design", approval: approval(8), changed: ["design"] });
    expect(both).toMatchObject({ phase: "executing", approvals: { requirements: approval(7), design: approval(8), tasks: approval(3) } });
  });

  it("regenerating a later document accepts the change and restarts from that document", () => {
    const changed: SpecDocument[] = ["requirements"];
    const stale = apply(executing, { kind: "check", changed, tasksDone: false });
    expect(refused(stale, { kind: "start", document: "requirements", changed })).toContain("regenerate a document after it (design.md)");
    expect(refused(stale, { kind: "request_changes", document: "design" })).toContain("stale");
    const design = apply(stale, { kind: "start", document: "design", changed, current: { requirements: approval(5) } });
    expect(design).toMatchObject({ phase: "design", approvals: { requirements: approval(5), design: null, tasks: null } });
    expect(design).not.toHaveProperty("staleFrom");
    const tasksOnly = apply(stale, { kind: "start", document: "tasks", changed, current: { requirements: approval(5) } });
    expect(tasksOnly).toMatchObject({ phase: "tasks", approvals: { requirements: approval(5), design: approval(2), tasks: null } });
  });
});

describe("a spec folder without spec.json", () => {
  it("puts the last document there up for review, and approving it approves the earlier ones", () => {
    expect(inferredSpecState("requirements-first", new Set())).toMatchObject({ phase: "requirements" });
    expect(inferredSpecState("requirements-first", new Set(["requirements"]))).toMatchObject({ phase: "requirements" });
    const kiro = inferredSpecState("requirements-first", new Set(["requirements", "design", "tasks"]));
    expect(kiro).toMatchObject({ phase: "tasks", approvals: { requirements: null, design: null, tasks: null } });
    const approved = apply(kiro, { kind: "approve", document: "tasks", approval: approval(3), current: { requirements: approval(1), design: approval(2) } });
    expect(approved).toMatchObject({ phase: "executing", approvals: { requirements: approval(1), design: approval(2), tasks: approval(3) } });
  });
});
