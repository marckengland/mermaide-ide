// The `tasks.md` grammar (R3.3, R3.4; design: "Spec engine", "`tasks.md` grammar"). A superset of
// Kiro's checklist format:
//
//   - [ ] 1. Top-level task title
//     - [ ] 1.1 Sub-task title
//       - free-form detail lines
//       - _Requirements: 3.1, 3.4_
//       - _Role: backend_
//     - [ ]* 1.2 Optional task (skipped by "Run all")
//
// The parser is lossless: the document keeps every line's text and line ending, so
// `serializeTasks(parseTasks(x)) === x` for any string, and a status change rewrites only the one
// marker character. Everything the grammar doesn't know (headings, prose, code fences, stray
// bullets) is kept as it is. Tasks nest by indentation, and a non-blank line belongs to the
// nearest task above it that it's indented under.

/** A task's status, from its marker: `[ ]`, `[~]`, `[-]`, `[x]`. */
export const TASK_STATUSES = ["not_started", "queued", "in_progress", "completed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The marker character written for each status. */
export const STATUS_MARKERS: Readonly<Record<TaskStatus, string>> = { not_started: " ", queued: "~", in_progress: "-", completed: "x" };

/** Markers read as each status (`[X]` is read as completed, as GitHub does; `x` is written). */
const MARKER_STATUS: Readonly<Record<string, TaskStatus>> = { " ": "not_started", "~": "queued", "-": "in_progress", x: "completed", X: "completed" };

export type LineEnding = "" | "\n" | "\r\n";

/**
 * What a line is:
 * - task: a checklist item (`- [ ] 1.1 Title`)
 * - requirements, role: `- _Requirements: 3.1, 3.4_`, `- _Role: backend_`
 * - done-when: `- Done when: …`; status-note: `- Status: …` or `- Status (in progress): …`
 * - detail: any other bullet
 * - heading: `# …`; fence: a code fence or a line inside one; blank: whitespace only
 * - text: anything else (prose, tables, …)
 */
export type LineKind = "task" | "requirements" | "role" | "done-when" | "status-note" | "detail" | "heading" | "fence" | "blank" | "text";

export interface TasksLine {
  /** 0-based line index. */
  readonly index: number;
  /** The line without its ending. */
  readonly text: string;
  readonly eol: LineEnding;
  /** Where the line starts in the document (UTF-16 code units). */
  readonly offset: number;
  readonly kind: LineKind;
  /** The line index of the task the line belongs to (for a task line, its parent). */
  readonly owner: number | undefined;
}

export interface Task {
  /** `1`, `1.1`, `2.4b`; undefined when the title doesn't start with a number. */
  readonly id: string | undefined;
  /** The title after the id, trimmed. */
  readonly title: string;
  readonly status: TaskStatus;
  /** Marked `[ ]*`: skipped by "Run all". */
  readonly optional: boolean;
  /** The task's line index. */
  readonly line: number;
  /** 0 for a top-level task. */
  readonly depth: number;
  /** Leading whitespace width (a tab counts to the next multiple of 4). */
  readonly indent: number;
  /** Where the status character is in the document; a status change rewrites only this. */
  readonly markerOffset: number;
  /** From `_Requirements: …_` lines, in order. */
  readonly requirements: readonly string[];
  /** From the last `_Role: …_` line. */
  readonly role: string | undefined;
  /** From the last `Done when:` line. */
  readonly doneWhen: string | undefined;
  /** From the last `Status:` line (`Status (in progress):` included). */
  readonly statusNote: string | undefined;
  /** Indexes of the lines that belong to this task directly (not its sub-tasks'). */
  readonly details: readonly number[];
  readonly children: readonly Task[];
  /** The last line index of the task and everything under it (trailing blank lines excluded). */
  readonly end: number;
}

export interface TasksDocument {
  readonly lines: readonly TasksLine[];
  /** Top-level tasks, in document order. */
  readonly tasks: readonly Task[];
}

// A byte order mark can only start the first line; it's read as part of no indent.
const TASK_LINE = /^(\uFEFF?[ \t]*)[-*+][ \t]+\[([ xX~-])\](\*?)(?:[ \t]+(.*))?$/s;
const TASK_ID = /^(\d+(?:\.\d+)*[a-z]?)\.?(?:[ \t]+(.*))?$/s;
const REQUIREMENTS = /^[ \t]*[-*+][ \t]+_Requirements:[ \t]*(.*?)[ \t]*_[ \t]*$/s;
const ROLE = /^[ \t]*[-*+][ \t]+_Role:[ \t]*(.*?)[ \t]*_[ \t]*$/s;
const DONE_WHEN = /^[ \t]*[-*+][ \t]+Done when:[ \t]*(.*)$/s;
const STATUS_NOTE = /^[ \t]*[-*+][ \t]+Status(?:[ \t]*\([^)\n]*\))?:[ \t]*(.*)$/s;
const VERIFY = /^[ \t]*[-*+][ \t]+Verify R(\d+\.\d+) with `([^`\r\n]+)`[ \t]*$/;
const BULLET = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]|$)/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** Split text into lines, keeping each ending (`\n` or `\r\n`; a lone `\r` stays in the text). */
function splitLines(source: string): { text: string; eol: LineEnding; offset: number }[] {
  const lines: { text: string; eol: LineEnding; offset: number }[] = [];
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf("\n", start);
    if (newline === -1) {
      lines.push({ text: source.slice(start), eol: "", offset: start });
      break;
    }
    const crlf = newline > start && source[newline - 1] === "\r";
    lines.push({ text: source.slice(start, crlf ? newline - 1 : newline), eol: crlf ? "\r\n" : "\n", offset: start });
    start = newline + 1;
  }
  return lines;
}

function indentWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === " ") width += 1;
    else if (char === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

const isBlank = (text: string): boolean => /^[ \t\r]*$/.test(text);

/** The kind of a non-task, non-fence, non-blank line. */
function metaKind(text: string): { kind: LineKind; value?: string } {
  const requirements = REQUIREMENTS.exec(text);
  if (requirements) return { kind: "requirements", value: requirements[1] ?? "" };
  const role = ROLE.exec(text);
  if (role) return { kind: "role", value: role[1] ?? "" };
  const doneWhen = DONE_WHEN.exec(text);
  if (doneWhen) return { kind: "done-when", value: (doneWhen[1] ?? "").trim() };
  const note = STATUS_NOTE.exec(text);
  if (note) return { kind: "status-note", value: (note[1] ?? "").trim() };
  if (HEADING.test(text)) return { kind: "heading" };
  if (BULLET.test(text)) return { kind: "detail" };
  return { kind: "text" };
}

/** `3.1, 3.4` → `["3.1", "3.4"]`. */
const requirementIds = (value: string): string[] =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

interface Draft {
  id: string | undefined;
  title: string;
  status: TaskStatus;
  optional: boolean;
  line: number;
  depth: number;
  indent: number;
  markerOffset: number;
  requirements: string[];
  role: string | undefined;
  doneWhen: string | undefined;
  statusNote: string | undefined;
  details: number[];
  children: Draft[];
  end: number;
}

/** Parse a `tasks.md` document. Never fails: lines outside the grammar are kept as text. */
export function parseTasks(source: string): TasksDocument {
  const raw = splitLines(source);
  const lines: TasksLine[] = [];
  const roots: Draft[] = [];
  const stack: Draft[] = [];
  let fence: { char: string; length: number; owner: Draft | undefined } | undefined;

  const popTo = (width: number) => {
    while (stack.length > 0 && (stack.at(-1)?.indent ?? 0) >= width) stack.pop();
  };
  const own = (task: Draft | undefined, index: number) => {
    if (!task) return;
    task.details.push(index);
    for (const open of stack) open.end = index;
  };

  raw.forEach(({ text, eol, offset }, index) => {
    const push = (kind: LineKind, owner: Draft | undefined) => lines.push({ index, text, eol, offset, kind, owner: owner?.line });

    if (fence) {
      const close = FENCE.exec(text);
      const inside = fence;
      if (close?.[1] && close[1][0] === inside.char && close[1].length >= inside.length && isBlank(text.slice(text.indexOf(close[1]) + close[1].length))) fence = undefined;
      push("fence", inside.owner);
      own(inside.owner, index);
      return;
    }
    if (isBlank(text)) {
      push("blank", undefined);
      return;
    }
    const width = indentWidth(text);
    const task = TASK_LINE.exec(text);
    if (task) {
      popTo(width);
      const parent = stack.at(-1);
      const rest = task[4] ?? "";
      const numbered = TASK_ID.exec(rest);
      const draft: Draft = {
        id: numbered?.[1],
        title: (numbered ? (numbered[2] ?? "") : rest).trim(),
        status: MARKER_STATUS[task[2] ?? " "] ?? "not_started",
        optional: task[3] === "*",
        line: index,
        depth: stack.length,
        indent: width,
        markerOffset: offset + text.indexOf("[", (task[1] ?? "").length) + 1,
        requirements: [],
        role: undefined,
        doneWhen: undefined,
        statusNote: undefined,
        details: [],
        children: [],
        end: index,
      };
      (parent ? parent.children : roots).push(draft);
      push("task", parent);
      for (const open of stack) open.end = index;
      stack.push(draft);
      return;
    }
    popTo(width);
    const owner = stack.at(-1);
    const opener = FENCE.exec(text);
    if (opener?.[1]) {
      fence = { char: opener[1][0] ?? "`", length: opener[1].length, owner };
      push("fence", owner);
      own(owner, index);
      return;
    }
    const meta = metaKind(text);
    push(meta.kind, owner);
    own(owner, index);
    if (!owner || meta.value === undefined) return;
    switch (meta.kind) {
      case "requirements":
        owner.requirements.push(...requirementIds(meta.value));
        break;
      case "role":
        owner.role = meta.value;
        break;
      case "done-when":
        owner.doneWhen = meta.value;
        break;
      case "status-note":
        owner.statusNote = meta.value;
        break;
      default:
        break;
    }
  });

  const freeze = (draft: Draft): Task => ({ ...draft, requirements: [...draft.requirements], details: [...draft.details], children: draft.children.map(freeze) });
  return { lines, tasks: roots.map(freeze) };
}

/** The document's text: every line and its ending, in order. */
export function serializeTasks(document: TasksDocument): string {
  let text = "";
  for (const line of document.lines) text += line.text + line.eol;
  return text;
}

/** Every task, depth first in document order. */
export function allTasks(document: TasksDocument): Task[] {
  const out: Task[] = [];
  const walk = (tasks: readonly Task[]) => {
    for (const task of tasks) {
      out.push(task);
      walk(task.children);
    }
  };
  walk(document.tasks);
  return out;
}

/** Which task: by id (the first with that id) or by line index. */
export type TaskSelector = { readonly id: string } | { readonly line: number };

export function findTask(document: TasksDocument, selector: TaskSelector): Task | undefined {
  const tasks = allTasks(document);
  return "id" in selector ? tasks.find((task) => task.id === selector.id) : tasks.find((task) => task.line === selector.line);
}

/** Ids used by more than one task (a status change by id picks the first). */
export function duplicateTaskIds(document: TasksDocument): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of allTasks(document)) {
    if (task.id === undefined) continue;
    if (seen.has(task.id)) duplicates.add(task.id);
    seen.add(task.id);
  }
  return [...duplicates];
}

/** Every line index under a task (its line, its details, its sub-tasks), for building task context. */
export function taskLines(document: TasksDocument, task: Task): TasksLine[] {
  return document.lines.slice(task.line, task.end + 1);
}

/** Test commands declared for each criterion in the task's own bullets. */
export function taskTestMappings(document: TasksDocument, task: Task): ReadonlyMap<string, ReadonlySet<string>> {
  const mappings = new Map<string, Set<string>>();
  for (const index of task.details) {
    const line = document.lines[index];
    if (line?.kind !== "detail") continue;
    const match = VERIFY.exec(line.text);
    if (!match?.[1] || !match[2]) continue;
    const commands = mappings.get(match[1]) ?? new Set<string>();
    commands.add(match[2]);
    mappings.set(match[1], commands);
  }
  return mappings;
}

/**
 * The document with one task's status changed. Only the marker character changes; every other
 * character (whitespace, line endings, the `*`, the title) stays. Returns the same document when
 * the marker already says so.
 */
export function withTaskStatus(document: TasksDocument, task: Pick<Task, "markerOffset" | "status">, status: TaskStatus): TasksDocument {
  const source = serializeTasks(document);
  const marker = STATUS_MARKERS[status];
  if (task.status === status || source[task.markerOffset] === marker) return document;
  return parseTasks(source.slice(0, task.markerOffset) + marker + source.slice(task.markerOffset + 1));
}
