// CodeLens and hovers in a spec's tasks.md (R3.4, task 5.7; design: "Specs UI"), for workspace and
// Kiro specs alike. A "Run All Tasks" lens at the top; on each task line "Run Task" (5.5's
// command), "Show Receipt" once the task has one, and its status: the last receipt's outcome and
// attempts, else its checkbox state. A read-only spec (a spec.json from a newer Mermaide) shows the
// status but no Run lens. The hover on a task line lists its requirements, each linked to its
// criterion in requirements.md with the criterion's text, and its last receipt. Positions come from
// the editor's text; status, receipts, and criteria from the Specs model, which `mermaide.task`
// events reload, so the lenses refresh as a run moves. No VS Code APIs here: lens-ui.ts adapts it.
import type { TaskReceipt } from "@mermaide/protocol";
import { inline, outcomeLabel, taskLines, type SpecRef, type T, type TaskLine } from "./tasks.ts";
import { taskStatusLabel, type SpecEntry } from "./view.ts";

/** A lens: a command with its argument (a Specs view-like target), or plain text (`command` null). */
export interface TaskLens {
  readonly line: number;
  readonly title: string;
  readonly tooltip: string;
  readonly command: { readonly id: string; readonly argument: { readonly spec: SpecRef; readonly task?: { readonly id: string } } } | null;
}

/** A criterion of requirements.md: its id (`N.M`), 0-based line, and text. */
export interface Criterion {
  readonly id: string;
  readonly line: number;
  readonly text: string;
}

const REQUIREMENT_HEADING = /^#{2,4}\s+Requirement\s+(\d+)\b/i;
const HEADING = /^(#{1,6})\s+/;
const ITEM = /^ {0,3}(\d+)[.)]\s+(.*)$/;

/** requirements.md's criteria by id: numbered items under a `Requirement N` heading, as the Core reads them. */
export function criteriaOf(text: string): Map<string, Criterion> {
  const found = new Map<string, { id: string; line: number; lines: string[] }>();
  let requirement: string | undefined;
  let last: { lines: string[] } | undefined;
  let fence = false;
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const heading = REQUIREMENT_HEADING.exec(line);
    if (heading) {
      requirement = heading[1];
      last = undefined;
      return;
    }
    const level = HEADING.exec(line)?.[1]?.length;
    if (level !== undefined) {
      if (level <= 3) requirement = undefined;
      last = undefined;
      return;
    }
    const item = requirement === undefined ? null : ITEM.exec(line);
    if (item) {
      const id = `${requirement}.${item[1] ?? ""}`;
      last = { lines: [item[2] ?? ""] };
      found.set(id, { id, line: index, lines: last.lines });
    } else if (last && line.trim() !== "") last.lines.push(line);
    else last = undefined;
  });
  return new Map([...found].map(([id, criterion]) => [id, { id, line: criterion.line, text: criterion.lines.join(" ").replace(/\s+/g, " ").trim() }]));
}

/** A task's newest receipt, or undefined. */
export function lastReceipt(entry: SpecEntry, task: string): TaskReceipt | undefined {
  return entry.receipts.findLast((receipt) => receipt.task === task);
}

/** "passed, 1 of 3 attempts". */
function receiptStatus(t: T, receipt: TaskReceipt): string {
  return receipt.attempts === 1 ? t("{0}, 1 of {1} attempts", outcomeLabel(receipt.outcome, t), receipt.maxAttempts) : t("{0}, {1} of {2} attempts", outcomeLabel(receipt.outcome, t), receipt.attempts, receipt.maxAttempts);
}

/** The lenses for tasks.md's `text` of `entry`'s spec. */
export function taskLenses(t: T, entry: SpecEntry, text: string): TaskLens[] {
  const spec = entry.ref;
  const readOnly = entry.status?.readOnly ?? true;
  const lenses: TaskLens[] = [
    readOnly
      ? { line: 0, title: t("$(lock) Read-only"), tooltip: t("Its spec.json is from a newer version of Mermaide, so it's read-only until Mermaide is updated."), command: null }
      : { line: 0, title: t("$(run-all) Run All Tasks"), tooltip: t("Run the required tasks of {0} not completed yet, in dependency order", spec.id), command: { id: "mermaide.specs.runAllTasks", argument: { spec } } },
  ];
  for (const task of taskLines(text)) {
    const target = { spec, task: { id: task.id } };
    if (!readOnly) lenses.push({ line: task.line, title: t("$(play) Run Task"), tooltip: t("Run task {0} of {1} and verify it", task.id, spec.id), command: { id: "mermaide.specs.runTask", argument: target } });
    const receipt = lastReceipt(entry, task.id);
    if (receipt) {
      lenses.push({ line: task.line, title: t("Show Receipt"), tooltip: t("Show the receipt of task {0}'s last run", task.id), command: { id: "mermaide.specs.showReceipt", argument: target } });
      lenses.push({ line: task.line, title: t("Last run: {0}", receiptStatus(t, receipt)), tooltip: t("Ran {0}", receipt.at), command: null });
    } else {
      lenses.push({ line: task.line, title: task.status === "open" ? t("Not run yet") : taskStatusLabel(t, task.status), tooltip: t("No receipt yet: the status is tasks.md's checkbox"), command: null });
    }
  }
  return lenses;
}

/** The task's requirement ids: its own, else the nearest parent's (as the Core's task context reads them). */
function requirementsOf(tasks: readonly TaskLine[], index: number): { readonly ids: readonly string[]; readonly from: TaskLine | null } {
  const task = tasks[index];
  if (!task) return { ids: [], from: null };
  if (task.requirements.length > 0) return { ids: task.requirements, from: null };
  let depth = task.depth;
  for (let before = index - 1; before >= 0; before--) {
    const parent = tasks[before];
    if (!parent || parent.depth >= depth) continue;
    depth = parent.depth;
    if (parent.requirements.length > 0) return { ids: parent.requirements, from: parent };
  }
  return { ids: [], from: null };
}

/** How the hover links: to a line of a workspace-relative file, and to a command with its argument. */
export interface HoverLinks {
  file(file: string, line: number): string;
  command(id: string, argument: unknown): string;
}

/** The hover's markdown for the task on `line` of tasks.md's `text`, or null when that line isn't a task. */
export function taskHover(t: T, entry: SpecEntry, text: string, line: number, links: HoverLinks): string | null {
  const tasks = taskLines(text);
  const index = tasks.findIndex((task) => task.line === line);
  const task = tasks[index];
  if (!task) return null;
  const out: string[] = [`**${inline(`${task.id} ${task.title}`)}**`, ""];
  const { ids, from } = requirementsOf(tasks, index);
  const file = entry.status?.phases.find((phase) => phase.document === "requirements")?.file;
  const criteria = criteriaOf(entry.requirementsText ?? "");
  if (ids.length === 0) out.push(t("No requirements referenced."));
  else {
    out.push(from ? t("Requirements (from task {0}):", from.id) : t("Requirements:"), "");
    for (const id of ids) {
      const criterion = criteria.get(id);
      const label = file && criterion ? `[${id}](${links.file(file, criterion.line)})` : id;
      out.push(`- ${label} ${criterion ? inline(criterion.text) : t("(not in requirements.md)")}`);
    }
  }
  out.push("");
  const receipt = lastReceipt(entry, task.id);
  if (!receipt) out.push(t("Not run yet."));
  else {
    const changed = receipt.changedFiles.length === 1 ? t("1 changed file") : t("{0} changed files", receipt.changedFiles.length);
    const model = receipt.model ?? t("the session's default model");
    out.push(t("Last run: {0}, with {1}, {2}, took {3} s, {4}.", receiptStatus(t, receipt), inline(model), receipt.at, (receipt.durationMs / 1000).toFixed(1), changed));
    if (receipt.reason) out.push("", t("Why: {0}", inline(receipt.reason)));
    out.push("", `[${t("Show Receipt")}](${links.command("mermaide.specs.showReceipt", { spec: entry.ref, task: { id: task.id } })})`);
  }
  return out.join("\n");
}
