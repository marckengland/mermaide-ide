// "Run all" order (design: "Task execution", "Run all"): the required tasks in dependency order.
// A tasks.md can carry Kiro's `## Task Dependency Graph` section, a fenced JSON block of waves
// (`{"waves": [{"id": 0, "tasks": ["1.1"]}, …]}`); a task runs in the first wave that names it or
// one of its parents. Tasks no wave names come after the waves. Within a wave, and without a
// graph, tasks keep their order in the list (parents before children, then by number). A block
// that isn't the JSON Kiro writes is still read as far as it can be, and the run reports why.
import { allTasks, type Task, type TasksDocument } from "./tasks.ts";

const GRAPH_HEADING = /^ {0,3}#{2,6}[ \t]+Task Dependency Graph[ \t]*#*[ \t]*$/i;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const TASK_ID = /^\d+(?:\.\d+)*[a-z]?$/;

/**
 * A tasks.md's `## Task Dependency Graph`. `problem` is null when the block is the JSON Kiro
 * writes; otherwise it says what's wrong, and `waves` is what could still be read: a hand-edited
 * block that isn't valid JSON (a missing comma, say) is read wave by wave, and one with no
 * readable wave, or one that never closes, gives none (list order then).
 */
export interface DependencyGraph {
  readonly waves: readonly (readonly string[])[];
  readonly problem: string | null;
}

/** The graph of a tasks.md, or null when it has no `## Task Dependency Graph` block. */
export function dependencyWaves(document: TasksDocument): DependencyGraph | null {
  const lines = document.lines.map((line) => line.text);
  const heading = lines.findIndex((line) => GRAPH_HEADING.test(line));
  if (heading < 0) return null;
  let open = -1;
  let fence = "";
  for (let index = heading + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = FENCE_OPEN.exec(line);
    if (match) {
      open = index;
      fence = match[1] ?? "";
      break;
    }
    // Another heading first: the section has no block.
    if (/^ {0,3}#{1,6}[ \t]/.test(line)) return null;
  }
  if (open < 0) return null;
  // CommonMark: the closing fence is the opening's character, at least as long, and nothing else.
  const close = new RegExp(`^ {0,3}${fence[0] === "~" ? "~" : "`"}{${fence.length},}[ \\t]*$`);
  const body: string[] = [];
  let closed = false;
  for (let index = open + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (close.test(line)) {
      closed = true;
      break;
    }
    body.push(line);
  }
  const where = `The Task Dependency Graph in tasks.md (line ${heading + 1})`;
  if (!closed) return { waves: [], problem: `${where}: its code block never closes, so tasks run in list order.` };
  const text = body.join("\n");
  const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((id): id is string => typeof id === "string" && TASK_ID.test(id)) : []);
  let why: string;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "waves" in parsed && Array.isArray(parsed.waves)) {
      return { waves: parsed.waves.map((wave: unknown) => (typeof wave === "object" && wave !== null && "tasks" in wave ? ids(wave.tasks) : [])), problem: null };
    }
    why = `it has no "waves" list`;
  } catch (error) {
    why = `it isn't valid JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  const waves: string[][] = [];
  for (const match of text.matchAll(/"tasks"\s*:\s*\[([^\]]*)\]/g)) {
    waves.push([...(match[1] ?? "").matchAll(/"([^"]+)"/g)].flatMap((id) => (id[1] !== undefined && TASK_ID.test(id[1]) ? [id[1]] : [])));
  }
  return { waves, problem: waves.length > 0 ? `${where}: ${why}, so it was read wave by wave.` : `${where}: ${why}, and no wave could be read, so tasks run in list order.` };
}

/** Whether a task and every task above it are required (not `[ ]*`). */
function requiredPath(task: Task, parents: ReadonlyMap<Task, Task>): boolean {
  for (let current: Task | undefined = task; current; current = parents.get(current)) if (current.optional) return false;
  return true;
}

/** Each task's parent. */
export function taskParents(document: TasksDocument): Map<Task, Task> {
  const parents = new Map<Task, Task>();
  for (const task of allTasks(document)) for (const child of task.children) parents.set(child, task);
  return parents;
}

/** The tasks to run, in order, and what's wrong with the graph that ordered them (null when nothing is). */
export interface RunOrder {
  readonly tasks: Task[];
  readonly graphProblem: string | null;
}

/**
 * The tasks "Run all" (or "Start task" on a parent: `under`) runs, in order: required tasks
 * without sub-tasks, with an id, completed ones included (the caller skips them).
 */
export function runOrder(document: TasksDocument, under?: Task): RunOrder {
  const parents = taskParents(document);
  const scope = under ? allTasks({ lines: document.lines, tasks: [under] }) : allTasks(document);
  const leaves = scope.filter((task) => task.id !== undefined && task.children.length === 0 && requiredPath(task, parents));
  const graph = dependencyWaves(document);
  if (!graph) return { tasks: leaves, graphProblem: null };
  const wave = new Map<string, number>();
  graph.waves.forEach((ids, index) => {
    for (const id of ids) if (!wave.has(id)) wave.set(id, index);
  });
  const position = (task: Task): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let current: Task | undefined = task; current; current = parents.get(current)) {
      const at = current.id === undefined ? undefined : wave.get(current.id);
      if (at !== undefined) best = Math.min(best, at);
    }
    return best;
  };
  // A stable sort: list order within a wave, and for the tasks no wave names.
  const tasks = leaves.map((task, index) => ({ task, index, at: position(task) })).sort((a, b) => a.at - b.at || a.index - b.index).map((entry) => entry.task);
  return { tasks, graphProblem: graph.problem };
}
