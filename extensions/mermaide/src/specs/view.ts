// The Specs view's model (R3.4, R3.7, task 5.7; design: "Specs UI"): the workspace's specs grouped
// by root (`.mermaide/specs`, and connector roots such as Kiro's `.kiro/specs`), each with its
// workflow, phase, and connector badge, then its documents with their review state, then its
// tasks from tasks.md with their checkbox state and roll-up counts. `mermaide.spec`,
// `mermaide.task`, and `mermaide.bugfix` events load it again. It also decides the approve bar
// (a document waiting for approval) and the stale banner (an approved document changed since),
// and sends approve (with the SHA-256 of the text the user reviewed), request changes, and
// regenerate to the Core, which checks every transition. A read-only spec (a spec.json from a
// newer Mermaide) gets neither bar. No VS Code APIs here, so it runs in tests against a real Core.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { BUGFIX_EVENT, SPEC_EVENT, SpecActionResult, SpecContent, SpecList, SpecStatus, TASK_EVENT, TaskReceiptList, type EventEnvelope, type TaskReceipt, type SpecPhaseView, type SpecSummary } from "@mermaide/protocol";
import type { CallResult, CoreCall } from "../chat/store.ts";
import { parse, taskLines, type SpecRef, type T, type TaskLine } from "./tasks.ts";

type SpecRoot = SpecSummary["root"];
type SpecDocument = SpecPhaseView["document"];

/** Explorer uses the folder URI, while WorkspaceNavigator opens canonical paths (e.g. /private/var on macOS). */
export function specWorkspaceFile(root: string): (file: string) => string | undefined {
  const roots = new Set([root]);
  try { roots.add(realpathSync(root)); } catch { /* A disconnected folder can still have open editors. */ }
  return (file) => {
    for (const base of roots) {
      const path = relative(base, file);
      if (path && !path.startsWith("..") && !isAbsolute(path)) return path.split(sep).join("/");
    }
    return undefined;
  };
}

export interface SpecEntry {
  readonly ref: SpecRef;
  readonly files: SpecSummary["files"];
  /** null when the status couldn't be read (`error` says why). */
  readonly status: SpecStatus | null;
  readonly error: string | null;
  /** tasks.md's task lines, in order. */
  readonly tasks: readonly TaskLine[];
  /** Its task receipts, oldest first (for the tasks.md lenses and hovers). */
  readonly receipts: readonly TaskReceipt[];
  /** requirements.md's text as the Core read it, or null (for the hovers' criteria). */
  readonly requirementsText: string | null;
}

export type SpecNode =
  | { readonly kind: "root"; readonly root: SpecRoot; readonly specs: readonly SpecEntry[] }
  | { readonly kind: "spec"; readonly spec: SpecRef; readonly entry: SpecEntry }
  | { readonly kind: "document"; readonly spec: SpecRef; readonly entry: SpecEntry; readonly phase: SpecPhaseView }
  | { readonly kind: "tasks"; readonly spec: SpecRef; readonly entry: SpecEntry }
  | { readonly kind: "task"; readonly spec: SpecRef; readonly entry: SpecEntry; readonly task: TaskLine; readonly index: number };

/** What a tree item shows for a node: plain data, so it's testable; view-ui.ts makes the TreeItem. */
export interface SpecItemView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly tooltip: string;
  /** Codicon name. */
  readonly icon: string;
  /** For `when` clauses: `mermaide.spec;<workflow>;<phase>;<editable|readonly>;<tasks|notasks>`, `mermaide.specDocument;<document>;<status>;<editable|readonly>`, `mermaide.specTask;<status>;<editable|readonly>`. */
  readonly contextValue: string;
  readonly accessibilityLabel: string;
  readonly collapsible: boolean;
}

/** The connector a root belongs to: null for Mermaide's own. */
export function connectorOf(t: T, root: SpecRoot): string | null {
  switch (root) {
    case ".mermaide/specs":
      return null;
    case ".kiro/specs":
      return t("Kiro");
    default: {
      const _exhaustive: never = root;
      return _exhaustive;
    }
  }
}

export function workflowLabel(t: T, workflow: SpecStatus["workflow"]): string {
  switch (workflow) {
    case "requirements-first":
      return t("requirements first");
    case "design-first":
      return t("design first");
    case "quick":
      return t("Quick Spec");
    case "bugfix":
      return t("Bug Fix");
    case "plan":
      return t("Plan");
    default: {
      const _exhaustive: never = workflow;
      return _exhaustive;
    }
  }
}

export function phaseLabel(t: T, phase: SpecStatus["phase"]): string {
  switch (phase) {
    case "requirements":
      return t("requirements");
    case "bugfix":
      return t("bug analysis");
    case "plan":
      return t("planning");
    case "design":
      return t("design");
    case "tasks":
      return t("tasks");
    case "executing":
      return t("executing");
    case "done":
      return t("done");
    case "stale":
      return t("stale");
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function documentStatusLabel(t: T, status: SpecPhaseView["status"]): string {
  switch (status) {
    case "pending":
      return t("not started");
    case "draft":
      return t("to draft");
    case "drafting":
      return t("being drafted");
    case "review":
      return t("waiting for approval");
    case "approved":
      return t("approved");
    case "stale":
      return t("changed since approval");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function documentIcon(status: SpecPhaseView["status"]): string {
  switch (status) {
    case "pending":
      return "circle-large-outline";
    case "draft":
      return "edit";
    case "drafting":
      return "loading~spin";
    case "review":
      return "eye";
    case "approved":
      return "pass";
    case "stale":
      return "warning";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function taskIcon(status: TaskLine["status"]): string {
  switch (status) {
    case "open":
      return "circle-large-outline";
    case "in_progress":
      return "sync";
    case "done":
      return "pass-filled";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function taskStatusLabel(t: T, status: TaskLine["status"]): string {
  switch (status) {
    case "open":
      return t("not started");
    case "in_progress":
      return t("in progress");
    case "done":
      return t("completed");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

const editable = (entry: SpecEntry) => (entry.status?.readOnly ? "readonly" : "editable");

/** The direct subtasks of the task at `index` (the lines one level deeper until the next sibling). */
function subtasks(tasks: readonly TaskLine[], index: number): number[] {
  const parent = tasks[index];
  if (!parent) return [];
  const children: number[] = [];
  for (let next = index + 1; next < tasks.length; next++) {
    const task = tasks[next];
    if (!task || task.depth <= parent.depth) break;
    if (task.depth === parent.depth + 1) children.push(next);
  }
  return children;
}

/** Completed and total over a spec's tasks: the Core's counts when it has them, else tasks.md's lines. */
export function taskCounts(entry: SpecEntry): { readonly completed: number; readonly total: number; readonly required: number; readonly requiredCompleted: number } {
  if (entry.status?.tasks) return entry.status.tasks;
  const required = entry.tasks.filter((task) => !task.optional);
  return { completed: entry.tasks.filter((task) => task.status === "done").length, total: entry.tasks.length, required: required.length, requiredCompleted: required.filter((task) => task.status === "done").length };
}

/** The tree item for a node. */
export function describeSpecNode(t: T, node: SpecNode): SpecItemView {
  switch (node.kind) {
    case "root": {
      const connector = connectorOf(t, node.root);
      const label = connector ?? t("Workspace");
      const count = node.specs.length;
      const specs = count === 1 ? t("1 spec") : t("{0} specs", count);
      return {
        id: `root:${node.root}`,
        label,
        description: `${node.root} · ${specs}`,
        tooltip: connector ? t("Specs read in place from {0} through the {1} connector", node.root, connector) : t("This workspace's specs in {0}", node.root),
        icon: connector ? "plug" : "folder",
        contextValue: `mermaide.specRoot;${connector ? "connector" : "mermaide"}`,
        accessibilityLabel: t("{0} specs in {1}: {2}", label, node.root, count),
        collapsible: true,
      };
    }
    case "spec": {
      const { entry } = node;
      const status = entry.status;
      const connector = connectorOf(t, entry.ref.root);
      const id = `spec:${entry.ref.root}/${entry.ref.id}`;
      if (!status) {
        const why = entry.error ?? "";
        return { id, label: entry.ref.id, description: t("can't be read"), tooltip: why, icon: "error", contextValue: "mermaide.spec;unknown;unknown;readonly;notasks", accessibilityLabel: t("Spec {0} can't be read: {1}", entry.ref.id, why), collapsible: false };
      }
      const counts = taskCounts(entry);
      const parts = [connector, workflowLabel(t, status.workflow), phaseLabel(t, status.phase), status.readOnly ? t("read-only") : null, counts.total > 0 ? t("{0}/{1} tasks", counts.completed, counts.total) : null].filter((part): part is string => part !== null);
      const waiting = status.phases.filter((phase) => phase.status === "review").map((phase) => phase.file);
      const tooltip = [
        t("{0} in {1}", entry.ref.id, status.folder),
        t("Workflow: {0}. Phase: {1}.", workflowLabel(t, status.workflow), phaseLabel(t, status.phase)),
        connector ? t("Read through the {0} connector.", connector) : null,
        status.readOnly ? t("Its spec.json is from a newer version of Mermaide, so it's read-only until Mermaide is updated.") : null,
        waiting.length > 0 ? t("Waiting for approval: {0}", waiting.join(", ")) : null,
        status.stale ? t("Changed since approval: {0}", status.stale.documents.join(", ")) : null,
      ].filter((line): line is string => line !== null);
      return {
        id,
        label: entry.ref.id,
        description: parts.join(" · "),
        tooltip: tooltip.join("\n\n"),
        icon: status.readOnly ? "lock" : status.phase === "stale" ? "warning" : status.phase === "done" ? "pass-filled" : waiting.length > 0 ? "eye" : "notebook",
        contextValue: ["mermaide.spec", status.workflow, status.phase, editable(entry), entry.files.includes("tasks.md") ? "tasks" : "notasks"].join(";"),
        accessibilityLabel: t("Spec {0}: {1}", entry.ref.id, parts.join(", ")),
        collapsible: true,
      };
    }
    case "document": {
      const { phase, entry } = node;
      const name = phase.file.split("/").at(-1) ?? phase.file;
      const state = documentStatusLabel(t, phase.status);
      const tooltip = [phase.file, state, phase.approval ? t("Approved {0}", phase.approval.at) : null, phase.error].filter((line): line is string => typeof line === "string" && line.length > 0);
      return {
        id: `document:${entry.ref.root}/${entry.ref.id}/${phase.document}`,
        label: name,
        description: state,
        tooltip: tooltip.join("\n\n"),
        icon: documentIcon(phase.status),
        contextValue: ["mermaide.specDocument", phase.document, entry.status && pendingDraft(entry.status)?.document === phase.document ? "continuation" : phase.status, editable(entry)].join(";"),
        accessibilityLabel: t("{0} of spec {1}: {2}", name, entry.ref.id, state),
        collapsible: false,
      };
    }
    case "tasks": {
      const counts = taskCounts(node.entry);
      const summary = counts.required === counts.total ? t("{0} of {1} completed", counts.completed, counts.total) : t("{0} of {1} completed ({2} of {3} required)", counts.completed, counts.total, counts.requiredCompleted, counts.required);
      return {
        id: `tasks:${node.entry.ref.root}/${node.entry.ref.id}`,
        label: t("Tasks"),
        description: summary,
        tooltip: t("The tasks of {0} in tasks.md: {1}", node.entry.ref.id, summary),
        icon: "checklist",
        contextValue: `mermaide.specTasks;${editable(node.entry)}`,
        accessibilityLabel: t("Tasks of spec {0}: {1}", node.entry.ref.id, summary),
        collapsible: node.entry.tasks.length > 0,
      };
    }
    case "task": {
      const { task, entry } = node;
      const children = subtasks(entry.tasks, node.index);
      const done = children.filter((index) => entry.tasks[index]?.status === "done").length;
      const state = taskStatusLabel(t, task.status);
      const parts = [children.length > 0 ? t("{0}/{1}", done, children.length) : null, task.status === "open" ? null : state, task.optional ? t("optional") : null].filter((part): part is string => part !== null);
      return {
        id: `task:${entry.ref.root}/${entry.ref.id}/${task.id}`,
        label: `${task.id} ${task.title}`,
        description: parts.join(" · "),
        tooltip: [`${task.id} ${task.title}`, state, children.length > 0 ? t("{0} of {1} subtasks completed", done, children.length) : null, task.optional ? t("Optional task") : null].filter((line): line is string => line !== null).join("\n\n"),
        icon: taskIcon(task.status),
        contextValue: ["mermaide.specTask", task.status, editable(entry)].join(";"),
        accessibilityLabel: t("Task {0} {1}: {2}", task.id, task.title, parts.length > 0 ? parts.join(", ") : state),
        collapsible: children.length > 0,
      };
    }
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

// ── The approve bar and the stale banner ─────────────────────────────────────────

/**
 * The bar on an open spec document: `approve` while it waits for approval (Approve, Request
 * changes; a plan approves through "Approve and execute" and bugfix.md through "Fix Bug", whose
 * checks the Core runs), `stale` when it changed since its approval (Re-approve, Regenerate the
 * next document with what's affected). None for a read-only spec.
 */
export type SpecBanner =
  | { readonly kind: "approve"; readonly spec: SpecRef; readonly phase: SpecPhaseView; readonly via: "approve" | "executePlan" | "fixBug" }
  | { readonly kind: "stale"; readonly spec: SpecRef; readonly phase: SpecPhaseView; readonly regenerate: SpecDocument; readonly summary: string | null; readonly affected: number };

/** The next unwritten document, tied to the approval that made it eligible. */
export interface PendingDraft {
  readonly document: SpecDocument;
  readonly afterApproval: string;
}

export function pendingDraft(status: SpecStatus): PendingDraft | undefined {
  if (status.readOnly || status.stale) return;
  const index = status.phases.findIndex(phase => phase.document === status.phase);
  const phase = status.phases[index];
  const afterApproval = status.phases[index - 1]?.approval?.sha256;
  if (phase?.status !== "draft" || !afterApproval) return;
  return { document: phase.document, afterApproval };
}

export function bannerFor(entry: SpecEntry, document: SpecDocument): SpecBanner | null {
  const status = entry.status;
  if (!status || status.readOnly) return null;
  const index = status.phases.findIndex((phase) => phase.document === document);
  const phase = status.phases[index];
  if (!phase) return null;
  if (phase.status === "review") return { kind: "approve", spec: entry.ref, phase, via: document === "plan" ? "executePlan" : document === "bugfix" ? "fixBug" : "approve" };
  if (phase.status === "stale") {
    const analysis = status.stale?.analysis;
    // Regenerating starts the next document from the accepted change; the last one is drafted again itself.
    const next = status.phases[index + 1]?.document ?? phase.document;
    return { kind: "stale", spec: entry.ref, phase, regenerate: next, summary: analysis?.summary ?? null, affected: (analysis?.designSections.length ?? 0) + (analysis?.tasks.length ?? 0) };
  }
  return null;
}

/** The bar's message and its buttons. */
export function describeBanner(t: T, banner: SpecBanner): { readonly message: string; readonly actions: readonly [string, string] } {
  const name = banner.phase.file.split("/").at(-1) ?? banner.phase.file;
  switch (banner.kind) {
    case "approve":
      return {
        message: t("{0} of {1} is waiting for your approval.", name, banner.spec.id),
        actions: [banner.via === "executePlan" ? t("Approve and Execute") : banner.via === "fixBug" ? t("Approve and Fix") : t("Approve"), t("Request Changes")],
      };
    case "stale": {
      const affected = banner.affected === 1 ? t("1 design section or task may be affected.") : t("{0} design sections and tasks may be affected.", banner.affected);
      return {
        message: [t("{0} of {1} changed since it was approved.", name, banner.spec.id), banner.summary, affected].filter((part): part is string => part !== null && part.length > 0).join(" "),
        actions: [t("Re-approve"), t("Regenerate Affected Sections")],
      };
    }
    default: {
      const _exhaustive: never = banner;
      return _exhaustive;
    }
  }
}

/** The SHA-256 of a document's text, as the Core hashes the file: what "Approve" sends as reviewed. */
export const documentSha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export type SpecActionOutcome = { readonly ok: true; readonly value: SpecActionResult } | Extract<CallResult, { ok: false }>;

const ROOTS: readonly SpecRoot[] = [".mermaide/specs", ".kiro/specs"];
const specQuery = (spec: SpecRef) => ({ params: { id: spec.id }, query: { root: spec.root } });

export class SpecsModel {
  readonly #call: CoreCall;
  readonly #onLog: (line: string) => void;
  readonly #listeners = new Set<() => void>();
  #entries: SpecEntry[] | undefined;
  #error: string | undefined;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: { readonly call: CoreCall; readonly onLog?: (line: string) => void }) {
    this.#call = options.call;
    this.#onLog = options.onLog ?? (() => undefined);
  }

  /** Every spec from the last load, in the Core's order; undefined before the first. */
  get entries(): readonly SpecEntry[] | undefined {
    return this.#entries;
  }

  get error(): string | undefined {
    return this.#error;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  async #load(summary: SpecSummary): Promise<SpecEntry> {
    const ref = { id: summary.id, root: summary.root };
    const hasTasks = summary.files.includes("tasks.md");
    const [status, content, receiptList] = await Promise.all([
      this.#call("getSpecStatus", specQuery(ref)),
      hasTasks ? this.#call("getSpec", specQuery(ref)) : Promise.resolve(undefined),
      hasTasks ? this.#call("listTaskReceipts", specQuery(ref)) : Promise.resolve(undefined),
    ]);
    const parsed = parse(SpecStatus, status);
    const files = content ? parse(SpecContent, content) : undefined;
    const text = (name: string) => (files?.ok ? (files.value.files.find((file) => file.name === name)?.text ?? null) : null);
    const receipts = receiptList ? parse(TaskReceiptList, receiptList) : undefined;
    if (!parsed.ok) this.#onLog(`[specs] couldn't read the status of ${summary.root}/${summary.id}: ${parsed.message}`);
    if (receipts && !receipts.ok) this.#onLog(`[specs] couldn't read the receipts of ${summary.root}/${summary.id}: ${receipts.message}`);
    return {
      ref,
      files: summary.files,
      status: parsed.ok ? parsed.value : null,
      error: parsed.ok ? null : parsed.message,
      tasks: taskLines(text("tasks.md") ?? ""),
      receipts: receipts?.ok ? receipts.value.receipts : [],
      requirementsText: text("requirements.md"),
    };
  }

  /** Load the list and every spec's status (a status read also re-checks staleness in the Core). */
  async refresh(): Promise<void> {
    const mine = ++this.#generation;
    const listed = parse(SpecList, await this.#call("listSpecs", {}));
    if (!listed.ok) {
      if (mine !== this.#generation) return;
      this.#error = listed.message;
      this.#onLog(`[specs] couldn't list the specs: ${listed.message}`);
      this.#changed();
      return;
    }
    const entries = await Promise.all(listed.value.specs.map((summary) => this.#load(summary)));
    if (mine !== this.#generation) return;
    this.#entries = entries;
    this.#error = undefined;
    this.#changed();
  }

  /** A Core event: a spec, task, or Bug Fix change loads the view again (debounced, as they come in bursts). */
  handle(event: EventEnvelope): void {
    if (event.type !== SPEC_EVENT && event.type !== TASK_EVENT && event.type !== BUGFIX_EVENT) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.refresh(), 50);
  }

  /** The top level: one node per root that has specs, Mermaide's first. */
  roots(): SpecNode[] {
    const entries = this.#entries ?? [];
    return ROOTS.flatMap((root): SpecNode[] => {
      const specs = entries.filter((entry) => entry.ref.root === root);
      return specs.length > 0 ? [{ kind: "root", root, specs }] : [];
    });
  }

  children(node: SpecNode): SpecNode[] {
    switch (node.kind) {
      case "root":
        return node.specs.map((entry) => ({ kind: "spec", spec: entry.ref, entry }));
      case "spec": {
        const { entry } = node;
        const documents = (entry.status?.phases ?? []).map((phase): SpecNode => ({ kind: "document", spec: entry.ref, entry, phase }));
        return entry.files.includes("tasks.md") ? [...documents, { kind: "tasks", spec: entry.ref, entry }] : documents;
      }
      case "tasks":
        return node.entry.tasks.flatMap((task, index): SpecNode[] => (task.depth === 0 ? [{ kind: "task", spec: node.spec, entry: node.entry, task, index }] : []));
      case "task":
        return subtasks(node.entry.tasks, node.index).flatMap((index): SpecNode[] => {
          const task = node.entry.tasks[index];
          return task ? [{ kind: "task", spec: node.spec, entry: node.entry, task, index }] : [];
        });
      case "document":
        return [];
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }

  entry(spec: SpecRef): SpecEntry | undefined {
    return this.#entries?.find((entry) => entry.ref.id === spec.id && entry.ref.root === spec.root);
  }

  /** The spec document at a workspace-relative path (with `/`), if it's one. */
  documentAt(file: string): { readonly entry: SpecEntry; readonly phase: SpecPhaseView } | undefined {
    for (const entry of this.#entries ?? []) {
      const phase = entry.status?.phases.find((candidate) => candidate.file === file);
      if (phase) return { entry, phase };
    }
    return undefined;
  }

  /** The spec whose tasks.md is at a workspace-relative path (with `/`), if it's one. */
  tasksAt(file: string): SpecEntry | undefined {
    const found = this.documentAt(file);
    return found?.phase.document === "tasks" ? found.entry : undefined;
  }

  /** The bar for the document at a workspace-relative path, or null. */
  bannerAt(file: string): SpecBanner | null {
    const found = this.documentAt(file);
    return found ? bannerFor(found.entry, found.phase.document) : null;
  }

  async #action(route: "approveSpecPhase" | "requestSpecChanges" | "startSpecPhase", spec: SpecRef, document: SpecDocument, body: Record<string, string>): Promise<SpecActionOutcome> {
    const result = await this.#call(route, { params: { id: spec.id, phase: document }, query: { root: spec.root }, body });
    void this.refresh();
    if (!result.ok) return result;
    const parsed = SpecActionResult.safeParse(result.value);
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
  }

  /** Approve a document as reviewed: the Core refuses (409) when the file's SHA-256 is no longer `sha256`. */
  approve(spec: SpecRef, document: SpecDocument, sha256: string): Promise<SpecActionOutcome> {
    return this.#action("approveSpecPhase", spec, document, { sha256 });
  }

  /** Send feedback to the document's phase session as its next turn. */
  requestChanges(spec: SpecRef, document: SpecDocument, feedback: string): Promise<SpecActionOutcome> {
    return this.#action("requestSpecChanges", spec, document, { feedback });
  }

  draft(spec: SpecRef, next: PendingDraft): Promise<SpecActionOutcome> {
    return this.#action("startSpecPhase", spec, next.document, { afterApproval: next.afterApproval });
  }

  /** Start a document's phase again: after a stale document, the next one is drafted with what's affected. */
  regenerate(spec: SpecRef, document: SpecDocument): Promise<SpecActionOutcome> {
    return this.#action("startSpecPhase", spec, document, {});
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#listeners.clear();
  }
}
