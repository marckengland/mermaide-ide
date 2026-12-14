// A spec task's context (design: "Task execution", "Task context"): the first message of the
// task's session. It holds the task and its sub-bullets, the requirements it references in full,
// the design sections that reference them, the files the task names (as `#File` references, so
// they're in the turn's file set and their fileMatch steering applies), the tasks already
// completed, and the files earlier tasks changed. Steering itself arrives through the session's
// system prompt (the Core's prompt builder); its tokens count against the budget here.
//
// The budget, in estimated tokens (the engine's `estimateTokens`): the task, the lists, and the
// referenced criteria come first; then the design sections that reference them, then the named
// files, then the rest of requirements.md and of design.md. What doesn't fit is named under "Left
// out", so the agent can read it with its tools. Over budget, the referenced criteria get the rest of the budget.
import { MAX_REFERENCE_CHARS, MAX_REFERENCE_TOTAL_CHARS, MAX_REFERENCES, type ReferencePart } from "@mermaide/protocol";
import { markdownSections, referencedIds, referencesChange } from "./impact.ts";
import { parseRequirements } from "./requirements.ts";
import type { SpecWorkflow } from "./spec-state.ts";
import { allTasks, taskLines, type Task, type TasksDocument } from "./tasks.ts";

/** The context budget by default, in estimated tokens. */
export const DEFAULT_TASK_CONTEXT_TOKENS = 32_000;

/** A file the task names, as the runner read it (`text` null when it can't be attached, with why). */
export interface NamedFile {
  /** Workspace-relative, with `/`. */
  readonly path: string;
  readonly text: string | null;
  readonly why?: string;
}

export interface TaskContextInput {
  /** The spec folder, workspace-relative with a trailing `/`. */
  readonly folder: string;
  readonly workflow: SpecWorkflow;
  readonly tasks: TasksDocument;
  readonly task: Task;
  readonly requirements: string | null;
  readonly design: string | null;
  readonly files: readonly NamedFile[];
  /** Files earlier tasks of the spec changed (their receipts). */
  readonly touchedFiles: readonly string[];
  /** The steering the session's system prompt will carry for these files and this prompt. */
  readonly steering: readonly { readonly label: string; readonly tokens: number }[];
  readonly budgetTokens: number;
  readonly estimate: (text: string) => number;
}

export interface TaskContext {
  readonly prompt: string;
  readonly references: ReferencePart[];
  /** Estimated tokens of the prompt, the references, and the steering. */
  readonly tokens: number;
  /** What was left out for the budget. */
  readonly omitted: readonly string[];
}

/** Backticked paths in a task's text that look like files (`src/a.ts`, `tasks.md`). */
export function namedPaths(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/`([^`\s]+)`/g)) {
    const candidate = (match[1] ?? "").replace(/[.,:;]+$/, "");
    if (!/^[\w@][\w./@+-]*$/.test(candidate) || candidate.split("/").includes("..")) continue;
    if (candidate.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(candidate)) found.add(candidate);
  }
  return [...found];
}

/**
 * A Quick Spec's combined tasks.md (R3.8, `prompts/workflows/quick-spec.md`): the body of its
 * `## Requirements` and `## Design` sections, or null for one it doesn't have. A heading inside
 * a code fence doesn't count; a section runs to the next level-1 or level-2 heading.
 */
export function quickSpecSections(text: string): { readonly requirements: string | null; readonly design: string | null } {
  const found: Record<"requirements" | "design", string[] | undefined> = { requirements: undefined, design: undefined };
  let current: string[] | undefined;
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) fence = marker[0];
    else if (fence !== undefined && marker?.[0] === fence) fence = undefined;
    else if (fence === undefined && /^#{1,2}\s/.test(line)) {
      const name = /^##\s+(requirements|design)\s*#*\s*$/i.exec(line)?.[1]?.toLowerCase();
      current = name === "requirements" || name === "design" ? (found[name] ??= []) : undefined;
      continue;
    }
    current?.push(line);
  }
  const body = (lines: string[] | undefined) => (lines === undefined ? null : lines.join("\n").trim() || null);
  return { requirements: body(found.requirements), design: body(found.design) };
}

/** The task's requirement ids: its own `_Requirements:_`, else the nearest parent's. */
export function taskRequirements(document: TasksDocument, task: Task): string[] {
  if (task.requirements.length > 0) return [...task.requirements];
  const chain: Task[] = [];
  const find = (tasks: readonly Task[], path: Task[]): boolean => {
    for (const candidate of tasks) {
      if (candidate === task) {
        chain.push(...path);
        return true;
      }
      if (find(candidate.children, [...path, candidate])) return true;
    }
    return false;
  };
  find(document.tasks, []);
  return [...(chain.reverse().find((parent) => parent.requirements.length > 0)?.requirements ?? [])];
}

/** A requirement's story: its intro without the heading and the "Acceptance Criteria" heading. */
function storyOf(block: { readonly title: string; readonly intro: string }): string {
  let text = block.intro.replace(/^#{2,4}\s+Requirement\s+\d+\b[:.]?\s*/i, "");
  if (text.startsWith(block.title)) text = text.slice(block.title.length);
  return text.replace(/#{1,6}\s*Acceptance Criteria\s*$/i, "").trim();
}

const fenced = (text: string, language = "markdown"): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n+$/, "")}\n${fence}`;
};

/** Paths in the task and its referenced design sections are metadata for role inference. */
export function taskCandidatePaths(input: Pick<TaskContextInput, "tasks" | "task" | "design">): string[] {
  const ids = taskRequirements(input.tasks, input.task);
  const relevant = (input.design === null ? [] : markdownSections(input.design)).filter((section) => [...referencedIds(section.heading + "\n" + section.text)].some((id) => ids.some((own) => referencesChange(id, new Set([own])) || referencesChange(own, new Set([id])))));
  return [...new Set(namedPaths([taskLines(input.tasks, input.task).map((line) => line.text).join("\n"), ...relevant.map((section) => section.text)].join("\n")))].sort();
}

/** Build the first message and its references (see the file comment). */
export function taskContext(input: TaskContextInput): TaskContext {
  const { task, estimate } = input;
  // A Quick Spec's requirements and design are sections of its one combined tasks.md.
  const names = input.workflow === "quick" ? { requirements: "tasks.md › Requirements", design: "tasks.md › Design" } : { requirements: "requirements.md", design: "design.md" };
  const ids = taskRequirements(input.tasks, task);
  const idSet = new Set(ids);
  const omitted: string[] = [];

  const head = [
    `Task ${task.id ?? "(no id)"} of the spec in \`${input.folder}\` (workflow: ${input.workflow}): ${task.title}`,
    "",
    "Implement this one task, with its tests. Don't edit the spec's documents: when you stop, Mermaide runs the project's build, the task's tests, typecheck, and lint, and marks the task completed in tasks.md once they pass. If they fail, you get the failures and try again.",
    "",
    "## The task",
    fenced(taskLines(input.tasks, task).map((line) => line.text).join("\n")),
  ].join("\n");
  const completed = allTasks(input.tasks).filter((other) => other.status === "completed" && other.id !== undefined);
  const lists: string[] = [];
  if (completed.length > 0) lists.push("## Completed tasks", ...completed.map((other) => `- ${other.id} ${other.title}`));
  if (input.touchedFiles.length > 0) lists.push("", "## Files earlier tasks changed", ...input.touchedFiles.map((file) => `- \`${file}\``));
  if (input.steering.length > 0) lists.push("", "## Steering for this task (in your system prompt)", ...input.steering.map((section) => `- ${section.label}`));

  let remaining = input.budgetTokens - estimate(head) - estimate(lists.join("\n")) - input.steering.reduce((sum, section) => sum + section.tokens, 0);
  const take = (text: string): boolean => {
    const cost = estimate(text);
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  };

  // Requirements: the referenced criteria, with their requirement's heading and story.
  const blocks = input.requirements === null ? [] : parseRequirements(input.requirements);
  const referenced = blocks.flatMap((block) => {
    const whole = idSet.has(block.id);
    const criteria = block.criteria.filter((criterion) => whole || idSet.has(criterion.id));
    if (criteria.length === 0) return [];
    return [[`### Requirement ${block.id}: ${block.title}`, storyOf(block), ...criteria.map((criterion) => `${criterion.id}. ${criterion.text}`)].filter((line) => line !== "").join("\n")];
  });
  let requirementsText = referenced.join("\n\n");
  if (requirementsText !== "" && !take(requirementsText)) {
    // Over budget: the criteria still come, cut to what's left.
    const chars = Math.max(0, remaining * 4);
    omitted.push(`the end of the task's referenced criteria (${names.requirements})`);
    requirementsText = `${requirementsText.slice(0, chars)}\n…`;
    remaining = 0;
  }

  // Design: the sections that reference the task's requirements.
  const sections = input.design === null ? [] : markdownSections(input.design);
  const relevant = sections.filter((section) => ids.length > 0 && [...referencedIds(`${section.heading}\n${section.text}`)].some((id) => ids.some((own) => referencesChange(id, new Set([own])) || referencesChange(own, new Set([id])))));
  const designParts: string[] = [];
  for (const section of relevant) {
    const text = `#### ${section.path}\n${section.text.trim()}`;
    if (take(text)) designParts.push(text);
    else omitted.push(`${names.design} › ${section.path}`);
  }

  // The files the task names, as references.
  const references: ReferencePart[] = [];
  let referenceChars = 0;
  for (const file of input.files) {
    if (file.text === null) {
      omitted.push(`\`${file.path}\`${file.why ? ` (${file.why})` : ""}`);
      continue;
    }
    const fits = references.length < MAX_REFERENCES && file.text.length <= MAX_REFERENCE_CHARS && referenceChars + file.text.length <= MAX_REFERENCE_TOTAL_CHARS;
    if (fits && take(file.text)) {
      references.push({ type: "reference", kind: "file", label: `#File ${file.path}`.slice(0, 200), source: file.path, text: file.text });
      referenceChars += file.text.length;
    } else {
      omitted.push(`\`${file.path}\``);
    }
  }

  // The rest of requirements.md and design.md, when there's room.
  let requirementsHeading = `## Requirements it references (${names.requirements})`;
  if (input.requirements !== null) {
    const full = input.requirements.trim();
    const extra = estimate(full) - estimate(requirementsText);
    if (full !== requirementsText && extra <= remaining) {
      remaining -= Math.max(0, extra);
      requirementsText = full;
      requirementsHeading = `## ${names.requirements} (the task references ${ids.join(", ") || "no criteria"})`;
    } else if (blocks.length > referenced.length) {
      const others = blocks.filter((block) => !referenced.some((text) => text.startsWith(`### Requirement ${block.id}:`)));
      const outline = others.map((block) => `- Requirement ${block.id}: ${block.title}`).join("\n");
      if (take(outline)) requirementsText = [requirementsText, "", `Other requirements (read ${names.requirements} for their criteria):`, outline].join("\n");
      else omitted.push(`the other requirements in ${names.requirements}`);
    }
  }
  let designHeading = `## Design sections for these requirements (${names.design})`;
  if (input.design !== null) {
    const full = input.design.trim();
    const extra = estimate(full) - estimate(designParts.join("\n\n"));
    if (extra <= remaining) {
      remaining -= Math.max(0, extra);
      designParts.splice(0, designParts.length, full);
      designHeading = `## ${names.design}`;
      omitted.splice(0, omitted.length, ...omitted.filter((item) => !item.startsWith(`${names.design} › `)));
    } else {
      const outline = sections.filter((section) => !relevant.includes(section)).map((section) => `- ${section.path}`).join("\n");
      if (outline !== "" && take(outline)) designParts.push(`Other sections (read ${names.design} for them):\n${outline}`);
      else if (outline !== "") omitted.push(`the outline of ${names.design}'s other sections`);
    }
  }

  const body = [head];
  if (requirementsText !== "") body.push("", requirementsHeading, requirementsText);
  if (designParts.length > 0) body.push("", designHeading, designParts.join("\n\n"));
  if (references.length > 0) body.push("", "## Files the task names", `Attached after this message: ${references.map((reference) => `\`${reference.source}\``).join(", ")}.`);
  if (lists.length > 0) body.push("", ...lists);
  if (omitted.length > 0) body.push("", "## Left out for the context budget (read them with your tools if you need them)", ...omitted.map((item) => `- ${item}`));
  const prompt = body.join("\n");
  const tokens = estimate(prompt) + references.reduce((sum, reference) => sum + estimate(reference.text), 0) + input.steering.reduce((sum, section) => sum + section.tokens, 0);
  return { prompt, references, tokens, omitted };
}
