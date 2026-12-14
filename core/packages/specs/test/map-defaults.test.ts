import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TaskReceipt } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { buildSpecMap } from "../src/index.ts";

it("keeps explicit skipped verification distinct when no check records exist", () => {
  const run = TaskReceipt.parse({ spec: "demo", root: ".kiro/specs", task: "1", title: "Implement", executor: "mermaide", outcome: "blocked", sessionId: "ses_00000000000000000000000000", model: null, role: null, modelSource: "none", attempts: 0, maxAttempts: 1, attemptResults: [], verification: "skipped", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: "No commands configured", attentionId: null, startedAt: "2026-11-02T01:00:00.000Z", at: "2026-11-02T01:00:01.000Z", durationMs: 1 });
  const snapshot = buildSpecMap({ spec: "demo", root: ".kiro/specs", documents: { tasks: { file: ".kiro/specs/demo/tasks.md", text: "- [ ] 1. Implement\n" } }, receipts: [run] });
  expect(snapshot.nodes.find((node) => node.id === "task:1")?.state).toBe("skipped");
  expect(snapshot.nodes.find((node) => node.id === "task:1")?.receipt?.sessionId).toBe(run.sessionId);
});
it("opens a bounded deterministic criterion neighborhood on the full project spec", () => {
  const folder = new URL("../../../../.kiro/specs/mermaide-ide/", import.meta.url);
  const documents = Object.fromEntries((["requirements", "design", "tasks"] as const).map((name) => [name, { file: `.kiro/specs/mermaide-ide/${name}.md`, text: readFileSync(fileURLToPath(new URL(`${name}.md`, folder)), "utf8") }]));
  const snapshot = buildSpecMap({ spec: "mermaide-ide", root: ".kiro/specs", documents, receipts: [] });
  expect(snapshot.nodes.map((node) => node.kind)).toContain("criterion");
  expect(snapshot.nodes.map((node) => node.kind)).toContain("task");
  expect(snapshot.nodes.map((node) => node.kind)).toContain("design");
  expect(snapshot.nodes.length).toBeLessThanOrEqual(60);
  expect(snapshot.omitted.nodes).toBeGreaterThan(200);
  const anchor = snapshot.nodes.find((node) => node.kind === "criterion");
  expect(snapshot.nodes.filter((node) => node.kind === "task" || node.kind === "design").every((node) => snapshot.edges.some((edge) => edge.from === anchor?.id && edge.to === node.id))).toBe(true);
});
