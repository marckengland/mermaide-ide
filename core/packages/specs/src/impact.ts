// Staleness analysis (R3.7, design: "Staleness"): when an approved document changed, which design
// sections and tasks need an update. The deterministic part diffs the approved and the current
// requirements.md into changed requirement ids and finds the design sections and tasks that
// reference them (tasks through 5.1's `_Requirements:_` lines). Then the `cheap` role refines the
// list with what a reference search can't see (a section that depends on a changed rule without
// naming it); it can add items and give reasons, never drop a direct reference. Nothing is
// regenerated until the user asks.
import { compareIds, diffRequirements, type RequirementChange } from "./requirements.ts";
import type { SpecDocument } from "./spec-state.ts";
import { allTasks, parseTasks, STATUS_MARKERS } from "./tasks.ts";

/** Spec analysis calls use step -4 (titles 0, loop checks -1 and -2, hook drafts -3; turn steps start at 1). */
export const SPEC_ANALYSIS_STEP = -4;

/** How much of each document the analysis prompt carries. */
export const SPEC_ANALYSIS_MAX_CHARS = 24_000;

export interface DesignSection {
  readonly heading: string;
  /** The headings above it and its own, joined with " › ". */
  readonly path: string;
  readonly level: number;
  /** 0-based line of the heading. */
  readonly line: number;
  readonly text: string;
}

/** A document's Markdown sections, one per heading (code fences skipped), each with the text up to the next heading. */
export function markdownSections(source: string): DesignSection[] {
  const sections: DesignSection[] = [];
  const stack: { level: number; heading: string }[] = [];
  let current: { heading: string; path: string; level: number; line: number; body: string[] } | undefined;
  let inFence = false;
  const close = () => {
    if (current) sections.push({ heading: current.heading, path: current.path, level: current.level, line: current.line, text: current.body.join("\n") });
  };
  source.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = inFence ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) {
      current?.body.push(line);
      return;
    }
    close();
    const level = match[1]?.length ?? 1;
    const heading = match[2] ?? "";
    while ((stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, heading });
    current = { heading, path: stack.map((entry) => entry.heading).join(" › "), level, line: index, body: [] };
  });
  close();
  return sections;
}

/**
 * The requirement ids a text refers to: `R3`, `R3.7`, `(R2.3)`, "Requirement 2, criterion 3",
 * "Requirements 3.1, 3.2", `_Requirements: 3.1, 3.4_`, and a traceability table's first cell.
 */
export function referencedIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\bR(\d+)(?:\.(\d+))?\b/g)) ids.add(match[2] ? `${match[1]}.${match[2]}` : (match[1] ?? ""));
  for (const match of text.matchAll(/\bRequirement\s+(\d+)(?:\s*,?\s*criterion\s+(\d+))?/gi)) ids.add(match[2] ? `${match[1]}.${match[2]}` : (match[1] ?? ""));
  for (const match of text.matchAll(/(?<![A-Za-z])(?:Requirements:?|Requirement:)\s*((?:\d+(?:\.\d+)?)(?:\s*(?:,|and)\s*\d+(?:\.\d+)?)*)/gi)) {
    for (const id of (match[1] ?? "").split(/\s*(?:,|and)\s*/)) if (id) ids.add(id);
  }
  for (const match of text.matchAll(/^\s*\|\s*R?(\d+(?:\.\d+)?)\s*\|/gm)) ids.add(match[1] ?? "");
  // Explicit same-requirement criterion ranges preserve every declared criterion. A broad
  // R3 remains broad; malformed/cross-requirement/huge ranges never synthesize coverage.
  const expand = (value: string) => {
    for (const match of value.matchAll(/\bR?(\d+)\.(\d+)\s*[-–—]\s*R?(\d+)\.(\d+)(?=$|[^0-9A-Za-z])/g)) {
      const first = Number(match[2]);
      const last = Number(match[4]);
      if (match[1] !== match[3] || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first || last - first > 2000) continue;
      for (let criterion = first; criterion <= last; criterion++) ids.add(`${match[1]}.${criterion}`);
    }
  };
  for (const match of text.matchAll(/\bR\d+\.\d+\s*[-–—]\s*R?\d+\.\d+\b/g)) expand(match[0]);
  for (const match of text.matchAll(/(?<![A-Za-z])Requirements?:\s*([^\n]+)/gi)) expand(match[1] ?? "");
  ids.delete("");
  return ids;
}

/** Whether a reference (`3` or `3.1`) points at a changed id (`3.1`, or `3` for the requirement's story). */
export function referencesChange(reference: string, changed: ReadonlySet<string>): boolean {
  if (changed.has(reference)) return true;
  const requirement = reference.split(".")[0] ?? reference;
  if (reference.includes(".")) return changed.has(requirement);
  return [...changed].some((id) => id.split(".")[0] === requirement);
}

export type ImpactSource = "reference" | "model";

export interface AffectedSection {
  readonly heading: string;
  readonly path: string;
  readonly line: number;
  /** The changed requirement ids it refers to (empty when only the model named it). */
  readonly requirements: readonly string[];
  readonly sources: readonly ImpactSource[];
  readonly reason: string | null;
}

export interface AffectedTask {
  /** The task's id in tasks.md; null for a task without a number. */
  readonly id: string | null;
  readonly title: string;
  readonly line: number;
  readonly requirements: readonly string[];
  readonly sources: readonly ImpactSource[];
  readonly reason: string | null;
}

export interface Impact {
  readonly changedRequirements: readonly RequirementChange[];
  readonly designSections: readonly AffectedSection[];
  readonly tasks: readonly AffectedTask[];
}

/** The changed documents' texts, approved and current (null: missing, or the approved text isn't kept). */
export interface ImpactInput {
  readonly changed: readonly SpecDocument[];
  readonly approved: Partial<Record<SpecDocument, string | null>>;
  readonly current: Partial<Record<SpecDocument, string | null>>;
}

/** The design sections and tasks that refer to changed requirement ids, from the documents alone. */
export function referenceImpact(input: ImpactInput): Impact {
  const approved = input.approved.requirements;
  const current = input.current.requirements;
  const changedRequirements = input.changed.includes("requirements") && approved != null ? diffRequirements(approved, current ?? "") : [];
  const ids = new Set(changedRequirements.map((change) => change.id));
  const designSections: AffectedSection[] = [];
  const tasks: AffectedTask[] = [];
  if (ids.size > 0) {
    // The design as it is now; while the design itself changed, its sections are the model's to judge.
    for (const section of markdownSections(input.current.design ?? "")) {
      const hits = [...referencedIds(`${section.heading}\n${section.text}`)].filter((reference) => referencesChange(reference, ids));
      if (hits.length > 0) designSections.push({ heading: section.heading, path: section.path, line: section.line, requirements: matchedIds(hits, ids), sources: ["reference"], reason: null });
    }
    for (const task of allTasks(parseTasks(input.current.tasks ?? ""))) {
      const hits = task.requirements.filter((reference) => referencesChange(reference, ids));
      if (hits.length > 0) tasks.push({ id: task.id ?? null, title: task.title, line: task.line, requirements: matchedIds(hits, ids), sources: ["reference"], reason: null });
    }
  }
  return { changedRequirements, designSections, tasks };
}

/** The changed ids a set of references covers, sorted. */
function matchedIds(references: readonly string[], changed: ReadonlySet<string>): string[] {
  return [...changed].filter((id) => references.some((reference) => referencesChange(reference, new Set([id])))).sort(compareIds);
}

/** tasks.md with every status marker reset: task runs change markers, which isn't a change to what was approved. */
export function withoutTaskStatuses(source: string): string {
  let text = source;
  for (const task of allTasks(parseTasks(source))) text = `${text.slice(0, task.markerOffset)}${STATUS_MARKERS.not_started}${text.slice(task.markerOffset + 1)}`;
  return text;
}

export const SPEC_ANALYSIS_SYSTEM_PROMPT = [
  "You check a spec for what an edit to an approved document affects.",
  "You get the changed requirement ids with their text before and after, the design's section headings, the tasks (id, title, requirement ids), and the items already found because they refer to a changed id.",
  "Name design sections and tasks that also need an update because they depend on what changed, even without naming its id. Only use headings and task ids from the lists you were given.",
  'Reply with one JSON object and nothing else: {"summary": string, "designSections": [{"heading": string, "reason": string}], "tasks": [{"id": string, "reason": string}]}. Give a reason for the items already found too.',
].join("\n");

const clip = (text: string | null | undefined) => {
  const value = text ?? "";
  return value.length > SPEC_ANALYSIS_MAX_CHARS ? `${value.slice(0, SPEC_ANALYSIS_MAX_CHARS)}\n…(cut)` : value;
};

/** The analysis call's user message. */
export function analysisPrompt(input: ImpactInput & { readonly impact: Impact; readonly spec: string }): string {
  const sections = markdownSections(input.current.design ?? "");
  const tasks = allTasks(parseTasks(input.current.tasks ?? ""));
  const changedDocuments = input.changed.map((document) => `${document}.md`).join(", ");
  const parts = [
    `Spec: ${input.spec}. Changed since approval: ${changedDocuments}.`,
    "",
    "Changed requirement ids:",
    ...(input.impact.changedRequirements.length > 0 ? input.impact.changedRequirements.map((change) => `- ${change.id} (${change.kind})\n  before: ${change.before ?? "(none)"}\n  after: ${change.after ?? "(none)"}`) : ["(none found by id)"]),
    "",
    "Design section headings:",
    ...(sections.length > 0 ? sections.map((section) => `- ${section.heading}`) : ["(no design.md)"]),
    "",
    "Tasks:",
    ...(tasks.length > 0 ? tasks.filter((task) => task.id).map((task) => `- ${task.id} ${task.title}${task.requirements.length > 0 ? ` [${task.requirements.join(", ")}]` : ""}`) : ["(no tasks.md)"]),
    "",
    "Already found by reference:",
    ...[...input.impact.designSections.map((section) => `- section: ${section.heading}`), ...input.impact.tasks.map((task) => `- task: ${task.id ?? task.title}`)],
  ];
  // A changed document other than requirements.md has no ids to diff: the model gets the texts.
  for (const document of input.changed.filter((document) => document !== "requirements")) {
    parts.push("", `${document}.md as approved:`, clip(input.approved[document] ?? "(not kept)"), "", `${document}.md now:`, clip(input.current[document] ?? "(deleted)"));
  }
  return parts.join("\n");
}

export interface AnalysisReply {
  readonly summary: string | null;
  readonly designSections: readonly { readonly heading: string; readonly reason: string | null }[];
  readonly tasks: readonly { readonly id: string; readonly reason: string | null }[];
}

/** The reply's JSON object (fenced or bare, thinking stripped), or why it isn't one. */
export function parseAnalysisReply(raw: string): { readonly ok: true; readonly reply: AnalysisReply } | { readonly ok: false; readonly message: string } {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/.exec(text)?.[1];
  const body = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, message: "the reply has no JSON object" };
  }
  if (typeof value !== "object" || value === null) return { ok: false, message: "the reply isn't a JSON object" };
  const record = (item: unknown): Record<string, unknown> => (typeof item === "object" && item !== null ? Object.fromEntries(Object.entries(item)) : {});
  const nonEmpty = (item: unknown) => (typeof item === "string" && item.trim() !== "" ? item.trim().slice(0, 500) : null);
  const object = record(value);
  const array = (key: string) => (Array.isArray(object[key]) ? object[key].map(record) : []);
  return {
    ok: true,
    reply: {
      summary: nonEmpty(object.summary),
      designSections: array("designSections").flatMap((item) => {
        const heading = nonEmpty(item.heading);
        return heading ? [{ heading, reason: nonEmpty(item.reason) }] : [];
      }),
      tasks: array("tasks").flatMap((item) => {
        const id = typeof item.id === "number" ? String(item.id) : nonEmpty(item.id);
        return id ? [{ id, reason: nonEmpty(item.reason) }] : [];
      }),
    },
  };
}

/** Add the model's items (only headings and task ids that exist) and reasons to the reference impact. */
export function refineImpact(input: { readonly impact: Impact; readonly reply: AnalysisReply; readonly design: string | null; readonly tasks: string | null }): Impact {
  const sections = markdownSections(input.design ?? "");
  const tasks = allTasks(parseTasks(input.tasks ?? ""));
  const designSections = [...input.impact.designSections];
  for (const named of input.reply.designSections) {
    const at = designSections.findIndex((section) => section.heading === named.heading);
    const existing = designSections[at];
    if (existing) {
      designSections[at] = { ...existing, sources: [...new Set([...existing.sources, "model" as const])], reason: existing.reason ?? named.reason };
      continue;
    }
    const section = sections.find((candidate) => candidate.heading === named.heading);
    if (section) designSections.push({ heading: section.heading, path: section.path, line: section.line, requirements: [], sources: ["model"], reason: named.reason });
  }
  const affected = [...input.impact.tasks];
  for (const named of input.reply.tasks) {
    const at = affected.findIndex((task) => task.id === named.id);
    const existing = affected[at];
    if (existing) {
      affected[at] = { ...existing, sources: [...new Set([...existing.sources, "model" as const])], reason: existing.reason ?? named.reason };
      continue;
    }
    const task = tasks.find((candidate) => candidate.id === named.id);
    if (task) affected.push({ id: named.id, title: task.title, line: task.line, requirements: [], sources: ["model"], reason: named.reason });
  }
  return { changedRequirements: input.impact.changedRequirements, designSections: designSections.sort((a, b) => a.line - b.line), tasks: affected.sort((a, b) => a.line - b.line) };
}

/**
 * Which models may run the analysis: the `cheap` role. Local-only mode, and a spec whose phase
 * session is pinned to a local model, keep it on local models; with no usable `cheap` model it
 * falls back to the session's model (else the default role), filtered the same way. An empty
 * chain means only the reference part runs.
 */
export function specAnalysisChain(input: { readonly sessionModel: string | null; readonly cheap: readonly string[]; readonly defaults: readonly string[]; readonly localOnly: boolean; readonly isLocal: (id: string) => boolean }): string[] {
  const keepLocal = input.localOnly || (input.sessionModel !== null && input.isLocal(input.sessionModel));
  const allowed = (ids: readonly string[]) => (keepLocal ? ids.filter(input.isLocal) : [...ids]);
  const cheap = allowed(input.cheap);
  return cheap.length > 0 ? cheap : allowed(input.sessionModel === null ? input.defaults : [input.sessionModel]);
}
