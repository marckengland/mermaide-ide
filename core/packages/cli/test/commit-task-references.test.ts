import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTaskReferences } from "../src/commit-task-references.ts";
it("includes actual task and requirement IDs only for admitted staged files", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "commit-refs-"))), folder = join(workspace, ".kiro/specs/demo");
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "tasks.md"), "# Tasks\n- [x] 1.1 Implement behavior\n  - _Requirements: 33.1, 33.7_\n  - _Role: backend_\n");
  let allowed = true;
  const refs = createTaskReferences({ workspace, readAllowed: () => allowed, receipts: () => ({ ok: true, value: [{ task: "1.1", changedFiles: ["src/a.ts"] }] }) });
  try {
    expect(await refs(["src/a.ts"], workspace)).toEqual(["spec:demo task:1.1", "R33.1", "R33.7"]);
    expect(await refs(["src/b.ts"], workspace)).toEqual([]);
    allowed = false; expect(await refs(["src/a.ts"], workspace)).toEqual([]);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
