import { expect, it } from "vitest";
import { taskCandidatePaths } from "../src/context.ts";
import { findTask, parseTasks } from "../src/tasks.ts";

it("uses task paths and relevant design paths without unrelated sections voting for a task's role", () => {
  const tasks = parseTasks("# Tasks\n- [ ] 1. Build the screen in `web/page.tsx`\n  - _Requirements: 1.1_\n");
  const task = findTask(tasks, { id: "1" })!;
  const design = "# Design\n## Screen (R1.1)\nUse `web/page.tsx` and `web/style.css`.\n## Unrelated (R2.1)\nUse `server/main.go` and `server/other.go`.\n";
  expect(taskCandidatePaths({ tasks, task, design })).toEqual(["web/page.tsx", "web/style.css"]);
});
