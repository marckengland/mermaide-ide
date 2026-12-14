import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseTasks } from "@mermaide/specs";
import { relativeInside } from "@mermaide/policy";
import type { TaskReceipt } from "@mermaide/protocol";

/** Receipt file lineage supplies references, never a claim that the staged code passed a check. */
export function createTaskReferences(options: {
  readonly workspace: string; readonly readAllowed: (file: string) => boolean;
  readonly receipts: (target: { id: string; root: TaskReceipt["root"] }) => { readonly ok: false } | { readonly ok: true; readonly value: readonly { readonly task: string; readonly changedFiles: readonly string[] }[] };
}): (files: readonly string[], repository: string) => Promise<string[]> {
  return async (files, repository) => {
    const staged = new Set(files.map((file) => path.relative(options.workspace, path.resolve(repository, file)).split(path.sep).join("/")));
    const references = new Set<string>();
    for (const root of [".mermaide/specs", ".kiro/specs"] as const) {
      const directory = path.join(options.workspace, root); if (!options.readAllowed(directory)) continue;
      let entries; try { entries = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries.slice(0, 500)) {
        if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9._-]*$/i.test(entry.name)) continue;
        const file = path.join(directory, entry.name, "tasks.md"); let descriptor: number | undefined;
        try {
          if (!options.readAllowed(file)) continue;
          const real = realpathSync(file), stat = lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576 || relativeInside(options.workspace, real) === undefined || !options.readAllowed(real)) continue;
          descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const before = fstatSync(descriptor), buffer = Buffer.alloc(stat.size + 1); let length = 0;
          while (length < buffer.length) { const size = readSync(descriptor, buffer, length, buffer.length - length, null); if (!size) break; length += size; }
          const after = fstatSync(descriptor);
          if (length !== stat.size || before.ino !== stat.ino || before.dev !== stat.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || !options.readAllowed(file)) continue;
          const tasks = parseTasks(buffer.subarray(0, length).toString("utf8"));
          const flatten = (nodes: typeof tasks.tasks): typeof tasks.tasks => nodes.flatMap((node) => [node, ...flatten(node.children)]);
          const indexed = new Map(flatten(tasks.tasks).map((task) => [task.id, task]));
          const receipts = options.receipts({ id: entry.name, root }); if (!receipts.ok) continue;
          for (const receipt of receipts.value) {
            if (!receipt.changedFiles.some((changed) => staged.has(changed.split(path.sep).join("/")))) continue;
            const task = indexed.get(receipt.task); if (!task) continue;
            references.add(`spec:${entry.name} task:${receipt.task}`);
            for (const requirement of task.requirements) references.add(`R${requirement}`);
          }
        } catch { /* Optional metadata stays absent when it cannot be admitted or parsed. */ }
        finally { if (descriptor !== undefined) closeSync(descriptor); }
      }
    }
    return [...references].slice(0, 500);
  };
}
