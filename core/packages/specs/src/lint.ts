// Spec lint (task 5.8, R18.3; design: "Testing strategy", `evals/spec`): the format checks the
// spec prompts promise, for any spec folder. Pure functions over document text, so the eval
// runner (`evals/spec/run.ts`), the prompt eval (`evals/prompts`), and tests share them.
//
// - EARS: every acceptance criterion is one of the six EARS patterns (ubiquitous, event-driven,
//   state-driven, unwanted behavior, optional feature, complex) and says SHALL, once: one
//   behavior per criterion, as the spec prompts ask. A bugfix.md's Expected and Unchanged
//   Behavior items are criteria too (Unchanged ones say SHALL CONTINUE TO).
// - Task grammar: tasks.md parses with 5.1's parser, every task has an id, ids are unique, a
//   sub-task's id extends its parent's by one level and it's indented two spaces per level, no
//   line looks like a task without parsing as one, and `_Role:_` values are known roles.
// - Coverage: every criterion is referenced by a task, every reference resolves, and every leaf
//   task has a `_Requirements:_` line.
//
// Each finding has a stable `key` (rule and ids, never a line number), which is what an
// allowlist of known violations names.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseRequirements, type Criterion } from "./requirements.ts";
import { allTasks, parseTasks, serializeTasks, type Task, type TasksDocument } from "./tasks.ts";

/** The six EARS patterns. `complex` combines two or more of the leading clauses (WHERE, WHILE, WHEN or IF). */
export const EARS_PATTERNS = ["ubiquitous", "event-driven", "state-driven", "unwanted", "optional", "complex"] as const;
export type EarsPattern = (typeof EARS_PATTERNS)[number];

/** The Model Roles R13.1 names; a `_Role:_` tag must be one of them unless the lint is given more. */
export const KNOWN_TASK_ROLES: readonly string[] = ["default", "spec", "frontend", "backend", "review", "research", "summarize", "cheap", "escalation"];

export const SPEC_LINT_RULES = ["document", "ears", "ears-one-shall", "task-parse", "task-id", "task-duplicate", "task-nesting", "task-role", "coverage-unreferenced", "coverage-unresolved", "coverage-leaf"] as const;
export type SpecLintRule = (typeof SPEC_LINT_RULES)[number];

export interface SpecFinding {
  readonly rule: SpecLintRule;
  /** The document, as its file name in the folder (`requirements.md`). */
  readonly file: string;
  /** 1-based line. */
  readonly line: number;
  /** Stable across edits elsewhere in the document: `ears:13.2`, `coverage-unresolved:5.8:18.9`. */
  readonly key: string;
  readonly message: string;
  /** For `ears`: the pattern the criterion was read as (from its first word), or null when no pattern starts that way. */
  readonly pattern?: EarsPattern | null;
}

export type EarsResult = { readonly ok: true; readonly pattern: EarsPattern } | { readonly ok: false; readonly attempted: EarsPattern | null; readonly reason: string };

const LEADING: Readonly<Record<string, EarsPattern>> = { WHEN: "event-driven", WHILE: "state-driven", IF: "unwanted", WHERE: "optional", THE: "ubiquitous" };
// WHERE, then WHILE, then WHEN or IF (IF needs ", THEN"), then THE <System> SHALL <response>.
// The clauses are lazy, so a comma inside a clause backtracks to the next ", THE" or keyword.
const EARS = /^(?:WHERE (?<where>.+?), )?(?:WHILE (?<while>.+?), )?(?:WHEN (?<when>.+?), |IF (?<if>.+?), THEN )?THE (?<system>.+?) SHALL (?<response>.+)$/s;
const KEYWORD_ORDER = ["WHERE", "WHILE", "WHEN|IF"] as const;
/** The regex's clause groups and the pattern each one alone makes. */
const CLAUSES: readonly (readonly ["where" | "while" | "when" | "if", EarsPattern])[] = [
  ["where", "optional"],
  ["while", "state-driven"],
  ["when", "event-driven"],
  ["if", "unwanted"],
];
const noPatterns = (): Record<EarsPattern, number> => ({ ubiquitous: 0, "event-driven": 0, "state-driven": 0, unwanted: 0, optional: 0, complex: 0 });

/** Classify one criterion's text (whitespace-normalized) as an EARS pattern, or say why it isn't one. */
export function classifyEars(text: string, options: { readonly continueTo?: boolean } = {}): EarsResult {
  const first = /^([^\s,]+)/.exec(text)?.[1];
  const attempted = first !== undefined ? (LEADING[first] ?? null) : null;
  if (!/\bSHALL\b/.test(text)) return { ok: false, attempted, reason: "has no SHALL" };
  if (options.continueTo && !/\bSHALL CONTINUE TO\b/.test(text)) return { ok: false, attempted, reason: "an Unchanged Behavior item says SHALL CONTINUE TO" };
  // Leading clauses out of order (WHEN …, WHILE …): checked first, because the regex's lazy
  // WHEN clause would otherwise swallow the WHILE clause after it.
  const keywords = [...text.matchAll(/(?:^|, )(WHERE|WHILE|WHEN|IF) /g)].map((found) => KEYWORD_ORDER.findIndex((group) => group.split("|").includes(found[1] ?? "")));
  if (keywords.some((rank, index) => index > 0 && rank < (keywords[index - 1] ?? 0))) return { ok: false, attempted, reason: "its clauses aren't in the order WHERE, WHILE, WHEN or IF" };
  const match = EARS.exec(text);
  if (match?.groups) {
    const clauses = CLAUSES.filter(([name]) => match.groups?.[name] !== undefined);
    const [only] = clauses;
    return { ok: true, pattern: clauses.length > 1 ? "complex" : only ? only[1] : "ubiquitous" };
  }
  if (attempted === null) return { ok: false, attempted, reason: `starts with "${first ?? ""}", not WHEN, WHILE, IF, WHERE, or THE` };
  if (attempted === "unwanted" && !/, THEN THE .+? SHALL /s.test(text)) return { ok: false, attempted, reason: 'an IF clause is followed by ", THEN THE <System> SHALL <response>"' };
  if (attempted === "ubiquitous") return { ok: false, attempted, reason: 'doesn\'t read "THE <System> SHALL <response>"' };
  return { ok: false, attempted, reason: `no ", THE <System> SHALL <response>" after the ${first} clause` };
}

/** A numbered item in a document: `N.M` criteria, or bugfix.md's `expected.1`. */
export interface SpecCriterion {
  readonly id: string;
  readonly text: string;
  /** 0-based. */
  readonly line: number;
  /** Unchanged Behavior items say SHALL CONTINUE TO. */
  readonly continueTo?: boolean;
}

/** The acceptance criteria of a requirements document (requirements.md, or a Quick Spec's Requirements section). */
export function requirementCriteria(source: string): SpecCriterion[] {
  return parseRequirements(source).flatMap((block) => block.criteria.map((criterion: Criterion) => ({ id: criterion.id, text: criterion.text, line: criterion.line })));
}

const BUGFIX_SECTIONS: Readonly<Record<string, { readonly prefix: string; readonly continueTo: boolean }>> = { "expected behavior": { prefix: "expected", continueTo: false }, "unchanged behavior": { prefix: "unchanged", continueTo: true } };

/** bugfix.md's Expected and Unchanged Behavior items (Current Behavior describes the bug, so it has no SHALL). */
export function bugfixCriteria(source: string): SpecCriterion[] {
  const out: { id: string; lines: string[]; line: number; continueTo: boolean }[] = [];
  let section: { readonly prefix: string; readonly continueTo: boolean } | undefined;
  let inFence = false;
  source
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      if (inFence) return;
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        section = BUGFIX_SECTIONS[(heading[1] ?? "").trim().toLowerCase()];
        return;
      }
      if (!section) return;
      const item = /^ {0,3}(\d+)[.)]\s+(.*)$/.exec(line);
      if (item) out.push({ id: `${section.prefix}.${item[1] ?? ""}`, lines: [item[2] ?? ""], line: index, continueTo: section.continueTo });
      else if (line.trim() !== "" && out.length > 0 && /^\s/.test(line)) out.at(-1)?.lines.push(line);
    });
  return out.map((item) => ({ id: item.id, text: item.lines.join(" ").replace(/\s+/g, " ").trim(), line: item.line, continueTo: item.continueTo }));
}

/** How many times a criterion says SHALL (SHALL NOT and SHALL CONTINUE TO count once each). */
export function shallCount(text: string): number {
  return text.match(/\bSHALL\b/g)?.length ?? 0;
}
/** EARS lint: one finding per criterion that isn't one of the six patterns or doesn't say SHALL, and one per criterion that says it more than once. */
export function lintEars(input: { readonly file: string; readonly criteria: readonly SpecCriterion[] }): { readonly findings: SpecFinding[]; readonly patterns: Readonly<Record<EarsPattern, number>> } {
  const patterns = noPatterns();
  const findings: SpecFinding[] = [];
  for (const criterion of input.criteria) {
    const result = classifyEars(criterion.text, { continueTo: criterion.continueTo === true });
    if (result.ok) patterns[result.pattern] += 1;
    else findings.push({ rule: "ears", file: input.file, line: criterion.line + 1, key: `ears:${criterion.id}`, pattern: result.attempted, message: `${criterion.id} ${result.attempted ? `(read as ${result.attempted})` : "(no EARS pattern)"}: ${result.reason}` });
    const shalls = shallCount(criterion.text);
    if (shalls > 1) findings.push({ rule: "ears-one-shall", file: input.file, line: criterion.line + 1, key: `ears-one-shall:${criterion.id}`, message: `${criterion.id} says SHALL ${shalls} times; a criterion states one behavior, so split it` });
  }
  return { findings, patterns };
}

const LOOKS_LIKE_TASK = /^[ \t]*[-*+][ \t]*\[[^\]\n]{0,3}\]/;

/** Task grammar lint for a parsed tasks document. */
export function lintTaskGrammar(input: { readonly file: string; readonly source: string; readonly document?: TasksDocument; readonly roles?: readonly string[] }): SpecFinding[] {
  const document = input.document ?? parseTasks(input.source);
  const findings: SpecFinding[] = [];
  const add = (rule: SpecLintRule, line: number, key: string, message: string) => findings.push({ rule, file: input.file, line: line + 1, key: `${rule}:${key}`, message });
  if (serializeTasks(document) !== input.source) add("task-parse", 0, "round-trip", "the tasks parser doesn't reproduce the document byte for byte");
  const tasks = allTasks(document);
  if (tasks.length === 0) add("task-parse", 0, "no-tasks", "has no tasks (`- [ ] 1. Title`)");
  for (const line of document.lines) if (line.kind !== "task" && line.kind !== "fence" && LOOKS_LIKE_TASK.test(line.text)) add("task-parse", line.index, `line:${line.text.trim().slice(0, 60)}`, `looks like a task but doesn't parse as one: "${line.text.trim().slice(0, 80)}" (markers are [ ], [~], [-], [x], and a space follows the dash)`);
  const seen = new Map<string, number>();
  const roles = new Set([...KNOWN_TASK_ROLES, ...(input.roles ?? [])]);
  const check = (task: Task, parent: Task | undefined) => {
    if (task.id === undefined) add("task-id", task.line, `title:${task.title.slice(0, 60)}`, `"${task.title.slice(0, 80)}" has no id (\`1.\`, \`1.1\`)`);
    else {
      const first = seen.get(task.id);
      if (first !== undefined) add("task-duplicate", task.line, task.id, `task ${task.id} is also on line ${first + 1}`);
      else seen.set(task.id, task.line);
      const segments = task.id.split(".");
      if (parent?.id !== undefined && !(task.id.startsWith(`${parent.id}.`) && segments.length === parent.id.split(".").length + 1)) add("task-nesting", task.line, task.id, `task ${task.id} is under task ${parent.id}, so its id is ${parent.id}.<n>`);
      else if (parent === undefined && segments.length !== 1) add("task-nesting", task.line, task.id, `task ${task.id} is a top-level task, so its id has one number`);
    }
    if (task.indent !== task.depth * 2) add("task-nesting", task.line, `indent:${task.id ?? task.title.slice(0, 40)}`, `task ${task.id ?? `"${task.title.slice(0, 40)}"`} is indented ${task.indent} spaces; at depth ${task.depth} the grammar uses ${task.depth * 2}`);
    if (task.role !== undefined && !roles.has(task.role)) add("task-role", task.line, task.id ?? task.title.slice(0, 40), `task ${task.id ?? task.title} has role "${task.role}", which isn't one of ${[...roles].join(", ")}`);
    for (const child of task.children) check(child, task);
  };
  for (const task of document.tasks) check(task, undefined);
  return findings;
}

/** Coverage lint: criteria no task references, references that don't resolve, and leaf tasks without requirements. */
export function lintCoverage(input: { readonly requirementsFile: string; readonly criteria: readonly SpecCriterion[]; readonly tasksFile: string; readonly document: TasksDocument }): { readonly findings: SpecFinding[]; readonly referenced: number; readonly covered: number } {
  const findings: SpecFinding[] = [];
  const known = new Set(input.criteria.map((criterion) => criterion.id));
  const covered = new Set<string>();
  let referenced = 0;
  for (const task of allTasks(input.document)) {
    const name = task.id ?? `line ${task.line + 1}`;
    for (const reference of task.requirements) {
      referenced += 1;
      if (known.has(reference)) covered.add(reference);
      else findings.push({ rule: "coverage-unresolved", file: input.tasksFile, line: task.line + 1, key: `coverage-unresolved:${name}:${reference}`, message: `task ${name} refers to ${reference}, which isn't a criterion in ${input.requirementsFile}` });
    }
    if (task.children.length === 0 && task.requirements.length === 0) findings.push({ rule: "coverage-leaf", file: input.tasksFile, line: task.line + 1, key: `coverage-leaf:${name}`, message: `task ${name} has no sub-tasks and no _Requirements:_ line` });
  }
  for (const criterion of input.criteria) if (!covered.has(criterion.id)) findings.push({ rule: "coverage-unreferenced", file: input.requirementsFile, line: criterion.line + 1, key: `coverage-unreferenced:${criterion.id}`, message: `criterion ${criterion.id} isn't referenced by any task in ${input.tasksFile}` });
  return { findings, referenced, covered: covered.size };
}

/** What a folder holds: a feature spec (requirements.md), a Quick Spec (tasks.md with its own requirements), a bugfix, or a plan. */
export type SpecFolderKind = "feature" | "quick" | "bugfix" | "plan" | "unknown";

export interface SpecLintReport {
  readonly kind: SpecFolderKind;
  /** The documents found, as file names. */
  readonly documents: readonly string[];
  readonly stats: {
    readonly criteria: number;
    readonly patterns: Readonly<Record<EarsPattern, number>>;
    readonly tasks: number;
    readonly references: number;
    readonly covered: number;
  };
  readonly findings: readonly SpecFinding[];
}

/** The documents to lint, as text (a missing document is undefined). */
export interface SpecDocuments {
  readonly requirements?: string | undefined;
  readonly tasks?: string | undefined;
  readonly bugfix?: string | undefined;
  readonly design?: string | undefined;
  readonly plan?: string | undefined;
}

const DOCUMENT_FILES = ["requirements", "design", "tasks", "bugfix", "plan"] as const;

/** Lint a spec's documents: EARS on its criteria, the task grammar on tasks.md, and coverage between them. */
export function lintSpecDocuments(documents: SpecDocuments, options: { readonly roles?: readonly string[] } = {}): SpecLintReport {
  const present = DOCUMENT_FILES.filter((name) => documents[name] !== undefined);
  const findings: SpecFinding[] = [];
  const patterns = noPatterns();
  const addPatterns = (counts: Readonly<Record<EarsPattern, number>>) => {
    for (const pattern of EARS_PATTERNS) patterns[pattern] += counts[pattern];
  };
  // A Quick Spec keeps its requirements in tasks.md.
  const quickRequirements = documents.requirements === undefined && documents.tasks !== undefined && /^#{2,4}\s+Requirement\s+\d+/im.test(documents.tasks);
  const kind: SpecFolderKind = documents.requirements !== undefined ? "feature" : quickRequirements ? "quick" : documents.bugfix !== undefined ? "bugfix" : documents.plan !== undefined ? "plan" : documents.tasks !== undefined || documents.design !== undefined ? "feature" : "unknown";
  if (present.length === 0) findings.push({ rule: "document", file: ".", line: 1, key: "document:none", message: "has no spec documents (requirements.md, design.md, tasks.md, bugfix.md, or plan.md)" });
  const requirementsFile = quickRequirements ? "tasks.md" : "requirements.md";
  const requirementsText = quickRequirements ? documents.tasks : documents.requirements;
  const criteria = requirementsText === undefined ? [] : requirementCriteria(requirementsText);
  if (requirementsText !== undefined) {
    if (criteria.length === 0) findings.push({ rule: "document", file: requirementsFile, line: 1, key: "document:no-criteria", message: "has no acceptance criteria (`### Requirement N:`, `#### Acceptance Criteria`, a numbered list)" });
    const ears = lintEars({ file: requirementsFile, criteria });
    findings.push(...ears.findings);
    addPatterns(ears.patterns);
  }
  let bugfixCount = 0;
  if (documents.bugfix !== undefined) {
    const items = bugfixCriteria(documents.bugfix);
    bugfixCount = items.length;
    if (!items.some((item) => item.id.startsWith("expected."))) findings.push({ rule: "document", file: "bugfix.md", line: 1, key: "document:no-expected", message: "has no numbered Expected Behavior items" });
    const ears = lintEars({ file: "bugfix.md", criteria: items });
    findings.push(...ears.findings);
    addPatterns(ears.patterns);
  }
  let tasks = 0;
  let references = 0;
  let covered = 0;
  if (documents.tasks !== undefined) {
    const document = parseTasks(documents.tasks);
    tasks = allTasks(document).length;
    findings.push(...lintTaskGrammar({ file: "tasks.md", source: documents.tasks, document, ...(options.roles ? { roles: options.roles } : {}) }));
    if (requirementsText !== undefined) {
      const coverage = lintCoverage({ requirementsFile, criteria, tasksFile: "tasks.md", document });
      findings.push(...coverage.findings);
      references = coverage.referenced;
      covered = coverage.covered;
    }
  }
  return { kind, documents: present.map((name) => `${name}.md`), stats: { criteria: criteria.length + bugfixCount, patterns, tasks, references, covered }, findings };
}

/** Lint a spec folder on disk (`.mermaide/specs/<name>/`, `.kiro/specs/<name>/`, or any folder with the documents). */
export function lintSpecFolder(dir: string, options: { readonly roles?: readonly string[] } = {}): SpecLintReport {
  const read = (name: string) => {
    const file = path.join(dir, `${name}.md`);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  };
  return lintSpecDocuments({ requirements: read("requirements"), design: read("design"), tasks: read("tasks"), bugfix: read("bugfix"), plan: read("plan") }, options);
}
