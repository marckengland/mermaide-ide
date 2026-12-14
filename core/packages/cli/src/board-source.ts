import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { SpecIdSchema, type BoardCandidate } from "@mermaide/protocol";
import { allTasks, parseTasks, readSpecState, withoutTaskStatuses, boardInputHash } from "@mermaide/specs";
import type { BoardJob, BoardSource } from "./board.ts";


export function createBoardSource(input: { workspace: string; readAllowed: (file: string) => boolean; approvedTasks?: (hash: string) => Promise<string | null> }): BoardSource {
  async function text(file: string): Promise<string> {
    if (!input.readAllowed(file) || await realpath(file) !== file || !input.readAllowed(await realpath(file))) throw new Error("Spec source is excluded or linked.");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat(); if (!before.isFile() || before.size > 2 * 1024 * 1024) throw new Error("Spec source exceeds the board inspection limit.");
      const bytes = Buffer.alloc(before.size + 1); let length = 0;
      while (length < bytes.length) { const result = await handle.read(bytes, length, bytes.length - length, null); if (!result.bytesRead) break; length += result.bytesRead; }
      const after = await handle.stat(), value = bytes.subarray(0, length).toString("utf8");
      if (length !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await realpath(file) !== file || !input.readAllowed(file) || !Buffer.from(value).equals(bytes.subarray(0, length))) throw new Error("Spec source changed during inspection.");
      return value;
    } finally { await handle.close(); }
  }
  async function read(target: Pick<BoardJob, "spec" | "root">) {
    SpecIdSchema.parse(target.spec);
    const folder = path.join(input.workspace, target.root, target.spec), stateFile = path.join(folder, "spec.json");
    const state = readSpecState(stateFile, await text(stateFile));
    if (!state.ok || state.readOnly || !["requirements-first", "design-first", "quick"].includes(state.state.workflow) || !["executing", "done"].includes(state.state.phase)) throw new Error("This spec does not have approved executable tasks.");
    const names = state.state.workflow === "quick" ? ["tasks"] : ["requirements", "design", "tasks"];
    const files = [];
    for (const name of names) {
      const value = await text(path.join(folder, name + ".md")), approval = state.state.approvals[name as "tasks" | "requirements" | "design"];
      if (!approval) throw new Error("All executable spec inputs require approval.");
      const hash = createHash("sha256").update(value).digest("hex");
      if (hash !== approval.sha256) {
        const original = name === "tasks" ? await input.approvedTasks?.(approval.sha256) : null;
        if (!original || createHash("sha256").update(original).digest("hex") !== approval.sha256 || withoutTaskStatuses(original) !== withoutTaskStatuses(value)) throw new Error("Spec inputs changed since approval.");
      }
      files.push({ name: name + ".md", text: value });
    }
    return { files, document: parseTasks(files.find(file => file.name === "tasks.md")!.text) };
  }
  return {
    capture: async target => {
      const source = await read(target), tasks = allTasks(source.document).filter(task => task.id === target.task);
      if (tasks.length !== 1 || tasks[0]!.children.length || tasks[0]!.status === "completed") throw new Error("Select one unfinished independent leaf task.");
      return boardInputHash(source.files);
    },
    candidates: async () => {
      const result: BoardCandidate[] = []; let count = 0;
      for (const root of [".mermaide/specs", ".kiro/specs"] as const) {
        const directory = path.join(input.workspace, root);
        if (!input.readAllowed(directory)) continue;
        try {
          if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) continue;
          const entries = await opendir(directory);
          for await (const entry of entries) {
            if (++count > 1000) break;
            if (!entry.isDirectory() || !SpecIdSchema.safeParse(entry.name).success) continue;
            try {
              const source = await read({ spec: entry.name, root }), ids = allTasks(source.document).map(task => task.id);
              const tasks = allTasks(source.document).filter(task => task.id && !task.children.length && task.status === "not_started" && ids.filter(id => id === task.id).length === 1).map(task => ({ id: task.id!, title: task.title.slice(0, 1000) }));
              if (tasks.length) result.push({ spec: entry.name, root, tasks });
            } catch { /* Unapproved, unreadable and malformed specs are never dispatch candidates. */ }
          }
        } catch { /* Missing spec roots are normal. */ }
      }
      return result;
    },
  };
}
