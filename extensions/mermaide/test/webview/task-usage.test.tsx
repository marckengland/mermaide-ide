import { dirname, join } from "node:path";
import { openDatabase } from "@mermaide/storage";
import { SpecRunState, TASK_EVENT, TaskEvent, TaskReceiptList, UsageReport } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ChatView } from "../../webview/chat/ChatView.tsx";
import { buildReceipt, scopeQuery } from "../../webview/shared/cost.ts";
import { loadSessionTaskCost } from "../../webview/chat/task-cost.ts";
import { openView, startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.skipIf(process.platform === "win32")("task usage attribution (FT7)", () => {
  it("records real task calls in task, spec and session totals and keeps the completion receipt", async () => {
    const core = await startCore(cleanups, {
      replies: [{ pieces: [], toolCalls: [{ id: "write_value", name: "write", args: { path: "src/value.txt", content: "42\n" } }] }, { pieces: ["Done."] }],
      files: {
        "scripts/build.sh": "echo build-ok\n",
        "scripts/test.sh": "grep -q 42 src/value.txt\n",
        ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n",
        ".mermaide/specs/demo/requirements.md": "# Requirements\n### Requirement 1: Value\n#### Acceptance Criteria\n1. THE Demo SHALL store 42 in src/value.txt.\n",
        ".mermaide/specs/demo/tasks.md": "# Implementation Plan\n- [ ] 1.1 Write `src/value.txt`\n  - _Requirements: 1.1_\n",
        ".mermaide/specs/demo/spec.json": JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } }),
        ".kiro/specs/demo/requirements.md": "# Requirements\n### Requirement 1: Value\n#### Acceptance Criteria\n1. THE Demo SHALL store 42 in src/value.txt.\n",
        ".kiro/specs/demo/tasks.md": "# Implementation Plan\n- [ ] 1.1 Write `src/value.txt`\n  - _Requirements: 1.1_\n",
        ".kiro/specs/demo/spec.json": JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } }),
      },
    });
    const events: TaskEvent[] = [];
    core.bridge.onEvent((event) => { if (event.type === TASK_EVENT) events.push(TaskEvent.parse(event.data)); });
    expect(await core.bridge.call("saveProject", { body: { text: JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" }), baseSha256: null } })).toMatchObject({ ok: true });
    expect(await core.bridge.call("runSpecTask", { params: { id: "demo", task: "1.1" }, query: { root: ".mermaide/specs" }, body: {} })).toMatchObject({ ok: true });
    await until(() => events.some((event) => event.reason === "ended"), "the task run to end");
    const read = await core.bridge.call("listTaskReceipts", { params: { id: "demo" }, query: {} });
    if (!read.ok) throw new Error(read.error.message);
    const receipt = TaskReceiptList.parse(read.value).receipts[0];
    expect(receipt).toMatchObject({ task: "1.1", spec: "demo", outcome: "passed", changedFiles: ["src/value.txt"] });
    if (!receipt) throw new Error("missing task receipt");
    const reports = await Promise.all(["task", "spec", "session"].map(async (group) => {
      const result = await core.bridge.call("getUsage", { query: { group, scope: "all", session: receipt.sessionId } });
      if (!result.ok) throw new Error(result.error.message);
      return UsageReport.parse(result.value);
    }));
    expect(reports[0]?.rows).toMatchObject([{ key: ".mermaide/specs/demo#1.1", calls: 2 }]);
    expect(reports[1]?.rows).toMatchObject([{ key: ".mermaide/specs/demo", calls: 2 }]);
    expect(reports[2]?.rows).toMatchObject([{ key: receipt.sessionId, calls: 2 }]);
    expect(reports[0]?.rows[0]?.costUsd.total).toBe(reports[2]?.rows[0]?.costUsd.total);
    const database = openDatabase(join(dirname(core.workspace), "data", "telemetry.db"));
    try {
      const calls = database.prepare("SELECT spec_id, task_id, agent_run_id, files_touched FROM llm_call ORDER BY step").all();
      expect(calls).toMatchObject([
        { spec_id: ".mermaide/specs/demo", task_id: ".mermaide/specs/demo#1.1", agent_run_id: expect.stringContaining(receipt.sessionId), files_touched: "[]" },
        { spec_id: ".mermaide/specs/demo", task_id: ".mermaide/specs/demo#1.1", agent_run_id: expect.stringContaining(receipt.sessionId), files_touched: '["src/value.txt"]' },
      ]);
    } finally { database.close(); }
    const view = openView(cleanups, core.bridge.relay, core.sync);
    expect(await view.host.call("getSpecRun", { params: { id: "demo" }, query: { root: ".mermaide/specs" } }, SpecRunState)).toMatchObject({ ok: true, value: { mode: null } });
    const task = await loadSessionTaskCost(view.host, receipt.sessionId);
    expect(task).toEqual({ scope: { kind: "task", id: ".mermaide/specs/demo#1.1", spec: ".mermaide/specs/demo", session: receipt.sessionId }, title: "demo / 1.1", complete: true });
    if (!task) throw new Error("missing task cost scope");
    const modelRows = await view.host.call("getUsage", { query: { group: "model", ...scopeQuery(task.scope) } }, UsageReport);
    if (!modelRows.ok) throw new Error(modelRows.error.message);
    await core.chat.refresh();
    await core.chat.select(receipt.sessionId);
    const props = {
      chat: core.chat.state, synced: true, core: { kind: "healthy", version: "0.0.0", protocol: 1, pid: 1 } as const,
      surface: "sidebar" as const, announcements: [], options: undefined,
      cost: { kind: "ready", receipt: buildReceipt({ kind: "session", id: receipt.sessionId }, reports[2]?.rows ?? []) } as const,
      taskCost: { entry: { kind: "ready", receipt: buildReceipt(task.scope, modelRows.value.rows) } as const, title: task.title, complete: task.complete },
      onSelect: () => undefined, onOpenInEditor: () => undefined, onNewSession: () => undefined,
      onSend: async () => ({ kind: "sent" as const }), onPick: async () => null, onChoose: () => undefined,
      onRename: async () => null, onPin: () => undefined, onExport: () => undefined, onSearch: async () => [],
      onAnswer: async () => null, onRestore: () => undefined, onUndoRestore: () => undefined, onShowChanges: () => undefined,
    };
    expect(await view.host.call("listTaskReceipts", { params: { id: "demo" }, query: { task: "1.1" } }, TaskReceiptList)).toMatchObject({ ok: true, value: { receipts: [{ sessionId: receipt.sessionId, outcome: "passed" }] } });
    const html = renderToStaticMarkup(<ChatView {...props} />);
    expect(html).toContain("Task cost:");
    expect(html).toContain("Session cost:");
    expect(html).toContain("Task receipt: demo / 1.1");
    expect(await core.bridge.call("runSpecTask", { params: { id: "demo", task: "1.1" }, query: { root: ".kiro/specs" }, body: {} })).toMatchObject({ ok: true });
    await until(() => events.filter((event) => event.reason === "ended").length === 2, "the other spec root's task to end");
    for (const group of ["spec", "task"] as const) {
      const result = await core.bridge.call("getUsage", { query: { group, scope: "workspace" } });
      if (!result.ok) throw new Error(result.error.message);
      const keys = UsageReport.parse(result.value).rows.map((row) => row.key).sort();
      expect(keys).toEqual(group === "spec" ? [".kiro/specs/demo", ".mermaide/specs/demo"] : [".kiro/specs/demo#1.1", ".mermaide/specs/demo#1.1"]);
    }
  }, 30_000);
});
