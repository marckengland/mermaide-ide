// Reading `tasks.md` from disk and changing a task's status in place (R3.4). `tasks.md` is the
// source of truth for task status (design: "Spec engine"), so a status change is a one-byte edit
// of the file: the file is read as bytes, the marker is replaced, and the result is written
// through a temp file and a rename. Every other byte stays as it was.
import { readFileSync } from "node:fs";
import { writeAtomic } from "@mermaide/config";
import { findTask, parseTasks, STATUS_MARKERS, type Task, type TaskSelector, type TasksDocument, type TaskStatus } from "./tasks.ts";

// `ignoreBOM` keeps a byte order mark in the text, so it's written back too.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type TasksRead = { readonly ok: true; readonly document: TasksDocument } | { readonly ok: false; readonly reason: "missing" | "encoding" | "io"; readonly message: string };

/** Read and parse a `tasks.md`. A file that isn't valid UTF-8 is refused (a status change couldn't keep its bytes). */
export function readTasksFile(file: string): TasksRead {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { ok: false, reason: missing ? "missing" : "io", message: `${file} ${missing ? "doesn't exist" : `can't be read: ${error instanceof Error ? error.message : String(error)}`}` };
  }
  try {
    return { ok: true, document: parseTasks(UTF8.decode(bytes)) };
  } catch {
    return { ok: false, reason: "encoding", message: `${file} isn't valid UTF-8` };
  }
}

export type StatusWrite =
  | { readonly ok: true; readonly task: Task; readonly previous: TaskStatus; readonly changed: boolean }
  | { readonly ok: false; readonly reason: "missing" | "encoding" | "io" | "not-found" | "conflict"; readonly message: string };

/**
 * Set one task's status in a `tasks.md` file. With `expected`, the change is refused (`conflict`)
 * when the file says something else, so a stale caller doesn't undo someone's edit.
 */
export function writeTaskStatus(input: { readonly file: string; readonly task: TaskSelector; readonly status: TaskStatus; readonly expected?: TaskStatus }): StatusWrite {
  const { file, status, expected } = input;
  const read = readTasksFile(file);
  if (!read.ok) return read;
  const task = findTask(read.document, input.task);
  const name = "id" in input.task ? `task ${input.task.id}` : `the task on line ${input.task.line + 1}`;
  if (!task) return { ok: false, reason: "not-found", message: `${file} has no ${name}` };
  if (expected !== undefined && task.status !== expected) return { ok: false, reason: "conflict", message: `${name} in ${file} is ${task.status}, not ${expected}` };
  if (task.status === status) return { ok: true, task, previous: task.status, changed: false };
  // The document was decoded from exactly these bytes, so the marker's byte offset is the UTF-8
  // length of the text before it. Markers are ASCII: one byte replaced by one byte.
  const source = read.document.lines.map((line) => line.text + line.eol).join("");
  const bytes = Buffer.from(source, "utf8");
  const at = Buffer.byteLength(source.slice(0, task.markerOffset), "utf8");
  bytes[at] = STATUS_MARKERS[status].charCodeAt(0);
  try {
    writeAtomic(file, bytes);
  } catch (error) {
    return { ok: false, reason: "io", message: `${file} can't be written: ${error instanceof Error ? error.message : String(error)}` };
  }
  const updated = findTask(parseTasks(UTF8.decode(bytes)), { line: task.line });
  return updated ? { ok: true, task: updated, previous: task.status, changed: true } : { ok: false, reason: "io", message: `${file} changed shape while writing ${name}` };
}
