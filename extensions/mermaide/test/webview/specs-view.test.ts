// Task 5.7 below the UI, against a real Core: the Specs view's model with a workspace spec, a Kiro
// spec read in place, and a Kiro spec whose spec.json is from a newer Mermaide (read-only). The
// tree by root with workflow, phase, connector badge, documents, and tasks with their checkbox
// state and roll-up counts; the approve bar and Approve with the reviewed SHA-256 (a stale hash
// refused with 409); `mermaide.spec` events alone reloading it; the stale banner with re-approve
// and regenerate; and no bar for the read-only spec.
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bannerFor, describeBanner, describeSpecNode, documentSha256, pendingDraft, specWorkspaceFile, SpecsModel, type SpecNode } from "../../src/specs/view.ts";
import { specTarget } from "../../src/specs/tasks.ts";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

const REQUIREMENTS = "# Requirements\n\n### Requirement 1: Store\n\n#### Acceptance Criteria\n1. THE Store SHALL keep a value.\n";
const DESIGN = "# Design\n\n## Overview\n\nA store (Requirement 1.1).\n";
const TASKS = "# Implementation Plan\n\n- [ ] 1. Store\n  - [x] 1.1 Write the store\n    - _Requirements: 1.1_\n  - [ ] 1.2 Read it back\n- [x] 2. Docs\n- [ ]* 3. Property test\n";

function walk(model: SpecsModel): { readonly node: SpecNode; readonly depth: number }[] {
  const out: { node: SpecNode; depth: number }[] = [];
  const visit = (node: SpecNode, depth: number) => {
    out.push({ node, depth });
    for (const child of model.children(node)) visit(child, depth + 1);
  };
  for (const root of model.roots()) visit(root, 0);
  return out;
}
const rows = (model: SpecsModel) =>
  walk(model).map(({ node, depth }) => {
    const view = describeSpecNode(t, node);
    return `${"  ".repeat(depth)}${view.label}${view.description ? ` — ${view.description}` : ""}`;
  });
const nodeOf = (model: SpecsModel, id: string) => walk(model).find(({ node }) => describeSpecNode(t, node).id === id)?.node;
const itemOf = (model: SpecsModel, id: string) => {
  const node = nodeOf(model, id);
  return node ? describeSpecNode(t, node) : undefined;
};

describe("the Specs view", () => {
  it("shows specs by root with badges, documents, and tasks; approves with the reviewed hash; follows events; shows the stale banner; never a bar on a read-only spec", async () => {
    const core = await startCore(cleanups, {
      replies: [],
      files: {
        ".mermaide/specs/login/requirements.md": REQUIREMENTS,
        ".kiro/specs/store/requirements.md": REQUIREMENTS,
        ".kiro/specs/store/design.md": DESIGN,
        ".kiro/specs/store/tasks.md": TASKS,
        ".kiro/specs/legacy/requirements.md": REQUIREMENTS,
        ".kiro/specs/legacy/spec.json": `${JSON.stringify({ version: 2, workflow: "requirements-first", phase: "requirements", approvals: { requirements: null, design: null, tasks: null } })}\n`,
      },
    });
    const workspace = realpathSync.native(core.workspace);
    const model = new SpecsModel({ call: (route, request) => core.bridge.call(route, request) });
    cleanups.push(() => model.dispose());
    await model.refresh();
    expect(model.error).toBeUndefined();
    // Only events load it again after this, so the waits below test the SSE path.
    cleanups.push(core.bridge.onEvent((event) => model.handle(event)));

    expect(rows(model)).toEqual([
      "Workspace — .mermaide/specs · 1 spec",
      "  login — requirements first · requirements",
      "    requirements.md — waiting for approval",
      "    design.md — not started",
      "    tasks.md — not started",
      "Kiro — .kiro/specs · 2 specs",
      "  legacy — Kiro · requirements first · requirements · read-only",
      "    requirements.md — waiting for approval",
      "    design.md — not started",
      "    tasks.md — not started",
      "  store — Kiro · requirements first · tasks · 2/5 tasks",
      "    requirements.md — not started",
      "    design.md — not started",
      "    tasks.md — waiting for approval",
      "    Tasks — 2 of 5 completed (2 of 4 required)",
      "      1 Store — 1/2",
      "        1.1 Write the store — completed",
      "        1.2 Read it back",
      "      2 Docs — completed",
      "      3 Property test — optional",
    ]);
    // Context values drive the menus (the 5.3/5.5/5.6 commands); a tree node is those commands' target.
    expect(itemOf(model, "spec:.kiro/specs/store")).toMatchObject({ contextValue: "mermaide.spec;requirements-first;tasks;editable;tasks", icon: "eye" });
    expect(itemOf(model, "spec:.kiro/specs/legacy")).toMatchObject({ contextValue: "mermaide.spec;requirements-first;requirements;readonly;notasks", icon: "lock", tooltip: expect.stringContaining("read-only until Mermaide is updated") });
    expect(itemOf(model, "root:.kiro/specs")).toMatchObject({ icon: "plug", tooltip: "Specs read in place from .kiro/specs through the Kiro connector" });
    expect(itemOf(model, "task:.kiro/specs/store/1.2")).toMatchObject({ contextValue: "mermaide.specTask;open;editable", icon: "circle-large-outline" });
    expect(itemOf(model, "task:.kiro/specs/store/1.1")).toMatchObject({ contextValue: "mermaide.specTask;done;editable", icon: "pass-filled" });
    expect(itemOf(model, "document:.mermaide/specs/login/requirements")).toMatchObject({ contextValue: "mermaide.specDocument;requirements;review;editable" });
    expect(specTarget(nodeOf(model, "task:.kiro/specs/store/1.2"))).toEqual({ spec: { id: "store", root: ".kiro/specs" }, task: "1.2" });
    expect(specTarget(nodeOf(model, "spec:.mermaide/specs/login"))).toEqual({ spec: { id: "login", root: ".mermaide/specs" } });

    // The approve bar on login's requirements.md; none on the read-only spec's, though it's waiting too.
    const login = { id: "login", root: ".mermaide/specs" as const };
    const bar = model.bannerAt(".mermaide/specs/login/requirements.md");
    expect(bar).toMatchObject({ kind: "approve", via: "approve", spec: login, phase: { document: "requirements" } });
    if (!bar) throw new Error("no approve bar");
    expect(describeBanner(t, bar)).toEqual({ message: "requirements.md of login is waiting for your approval.", actions: ["Approve", "Request Changes"] });
    expect(model.bannerAt(".kiro/specs/legacy/requirements.md")).toBeNull();
    const legacy = model.entry({ id: "legacy", root: ".kiro/specs" });
    if (!legacy) throw new Error("legacy isn't listed");
    expect(bannerFor(legacy, "requirements")).toBeNull();
    // The Core refuses it too.
    expect(await model.approve(legacy.ref, "requirements", documentSha256(REQUIREMENTS))).toMatchObject({ ok: false, error: { status: 409 } });

    // Approve sends the reviewed text's hash: after an edit the old one is refused (409), the new one approves.
    const loginFile = join(workspace, ".mermaide/specs/login/requirements.md");
    const reviewed = documentSha256(readFileSync(loginFile, "utf8"));
    const edited = `${REQUIREMENTS}2. THE Store SHALL keep it across restarts.\n`;
    writeFileSync(loginFile, edited);
    expect(await model.approve(login, "requirements", reviewed)).toMatchObject({ ok: false, error: { status: 409 } });
    const approved = await model.approve(login, "requirements", documentSha256(edited));
    if (!approved.ok) throw new Error(approved.error.message);
    expect(approved.value.spec.phases[0]).toMatchObject({ status: "approved", approval: { sha256: documentSha256(edited) } });
    expect(approved.value.spec.phase).toBe("design");
    await until(() => model.entry(login)?.status?.phase === "design", "the approval to show");
    expect(model.bannerAt(".mermaide/specs/login/requirements.md")).toBeNull();
    const next = pendingDraft(approved.value.spec);
    expect(next).toEqual({ document: "design", afterApproval: documentSha256(edited) });
    expect(itemOf(model, "document:.mermaide/specs/login/design")?.contextValue).toBe("mermaide.specDocument;design;continuation;editable");
    expect(pendingDraft({ ...approved.value.spec, readOnly: true })).toBeUndefined();
    expect(pendingDraft({ ...approved.value.spec, phases: approved.value.spec.phases.map(phase => phase.document === "design" ? { ...phase, status: "review" } : phase) })).toBeUndefined();

    // An approval from elsewhere (the palette, another window): the `mermaide.spec` event alone brings it in.
    const store = { id: "store", root: ".kiro/specs" as const };
    const tasksSha = model.entry(store)?.status?.phases.find((phase) => phase.document === "tasks")?.sha256;
    expect(await core.bridge.call("approveSpecPhase", { params: { id: "store", phase: "tasks" }, query: { root: ".kiro/specs" }, body: { sha256: tasksSha } })).toMatchObject({ ok: true });
    await until(() => model.entry(store)?.status?.phase === "executing", "mermaide.spec to reload the view");
    expect(rows(model).filter((row) => row.startsWith("  store") || row.startsWith("    requirements.md") || row.startsWith("    tasks.md")).slice(-3)).toEqual(["  store — Kiro · requirements first · executing · 2/5 tasks", "    requirements.md — approved", "    tasks.md — approved"]);

    // The stale banner: store's requirements.md edited after approval. A status read re-checks it; the event reloads the view.
    const storeFile = join(workspace, ".kiro/specs/store/requirements.md");
    const changed = REQUIREMENTS.replace("keep a value", "keep two values");
    writeFileSync(storeFile, changed);
    expect(await core.bridge.call("getSpecStatus", { params: { id: "store" }, query: { root: ".kiro/specs" } })).toMatchObject({ ok: true });
    await until(() => model.entry(store)?.status?.phase === "stale", "the stale event to reload the view");
    const stale = model.bannerAt(".kiro/specs/store/requirements.md");
    expect(stale).toMatchObject({ kind: "stale", regenerate: "design", phase: { document: "requirements", status: "stale" } });
    if (!stale) throw new Error("no stale banner");
    expect(describeBanner(t, stale)).toMatchObject({ message: expect.stringMatching(/^requirements\.md of store changed since it was approved\./), actions: ["Re-approve", "Regenerate Affected Sections"] });
    expect(itemOf(model, "document:.kiro/specs/store/requirements")).toMatchObject({ description: "changed since approval", icon: "warning", contextValue: "mermaide.specDocument;requirements;stale;editable" });
    expect(itemOf(model, "spec:.kiro/specs/store")).toMatchObject({ icon: "warning", tooltip: expect.stringContaining("Changed since approval: requirements") });
    // Re-approve records the new hash and clears it.
    const reapproved = await model.approve(store, "requirements", documentSha256(changed));
    if (!reapproved.ok) throw new Error(reapproved.error.message);
    expect(reapproved.value.spec).toMatchObject({ phase: "executing", stale: null });
    // Stale again, then Regenerate: the next document (design) is drafted again from the accepted change.
    writeFileSync(storeFile, REQUIREMENTS);
    await core.bridge.call("getSpecStatus", { params: { id: "store" }, query: { root: ".kiro/specs" } });
    await until(() => model.bannerAt(".kiro/specs/store/requirements.md")?.kind === "stale", "the stale banner again");
    const regenerated = await model.regenerate(store, "design");
    if (!regenerated.ok) throw new Error(regenerated.error.message);
    expect(regenerated.value.spec.phase).toBe("design");
    expect(regenerated.value.spec.phases[0]).toMatchObject({ status: "approved", approval: { sha256: documentSha256(REQUIREMENTS) } });
    await until(() => model.entry(store)?.status?.phase === "design", "the regenerated phase to show");
    expect(model.bannerAt(".kiro/specs/store/requirements.md")).toBeNull();
  }, 60_000);

  it("words a bar for plan.md and bugfix.md through their own approve commands", () => {
    const phase = (document: "plan" | "bugfix") => ({ document, file: `.mermaide/specs/x/${document}.md`, agent: "plan" as const, status: "review" as const, sha256: null, approval: null, sessionId: null, turnId: null, error: null });
    const entry = (document: "plan" | "bugfix") => ({
      ref: { id: "x", root: ".mermaide/specs" as const },
      files: [],
      error: null,
      tasks: [],
      receipts: [],
      requirementsText: null,
      status: { id: "x", root: ".mermaide/specs" as const, folder: ".mermaide/specs/x", workflow: document, phase: document, state: "file" as const, readOnly: false, phases: [phase(document)], stale: null, tasks: null, execution: null },
    });
    const plan = bannerFor(entry("plan"), "plan");
    const bugfix = bannerFor(entry("bugfix"), "bugfix");
    expect(plan && describeBanner(t, plan).actions).toEqual(["Approve and Execute", "Request Changes"]);
    expect(bugfix && describeBanner(t, bugfix).actions).toEqual(["Approve and Fix", "Request Changes"]);
  });
});

it("identifies the same spec in the workspace and the native editor's canonical path", () => {
  const root = mkdtempSync(join(tmpdir(), "spec-view-"));
  try {
    const alias = join(root, "alias");
    symlinkSync(root, alias, "junction");
    const file = ".mermaide/specs/login/tasks.md";
    const relativeFile = specWorkspaceFile(alias);
    expect(relativeFile(join(alias, file))).toBe(file);
    expect(relativeFile(join(realpathSync(root), file))).toBe(file);
    expect(relativeFile(join(root + "-other", file))).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
