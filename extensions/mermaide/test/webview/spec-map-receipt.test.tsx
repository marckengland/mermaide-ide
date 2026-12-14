import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { SpecMapSnapshot, TaskReceipt, type SpecMapNode } from "@mermaide/protocol";
import { buildSpecMap } from "@mermaide/specs";
import { mapReceiptMarkdown } from "../../src/specs/map-receipt.ts";
import { registerSpecTasks } from "../../src/specs/ui.ts";

type TestUri = { toString(): string };
const ui = vi.hoisted(() => ({
  commands: new Map<string, (argument: unknown) => Promise<unknown>>(),
  read: undefined as ((uri: TestUri) => string) | undefined,
  open: vi.fn<(command: string, uri: TestUri) => Promise<void>>(),
}));
vi.mock("vscode", () => ({
  Uri: { from: ({ scheme, path }: { scheme: string; path: string }) => ({ toString: () => scheme + ":" + path }) },
  EventEmitter: class { event = vi.fn(); fire = vi.fn(); dispose() {} },
  Disposable: { from: (...disposables: { dispose(): void }[]) => ({ dispose: () => disposables.forEach(value => value.dispose()) }) },
  workspace: { registerTextDocumentContentProvider: (_scheme: string, provider: { provideTextDocumentContent(uri: TestUri): string }) => {
    ui.read = uri => provider.provideTextDocumentContent(uri);
    return { dispose: () => { ui.read = undefined; } };
  } },
  commands: {
    executeCommand: ui.open,
    registerCommand: (name: string, run: (argument: unknown) => Promise<unknown>) => {
      ui.commands.set(name, run);
      return { dispose: () => ui.commands.delete(name) };
    },
  },
  StatusBarAlignment: { Left: 1 },
  window: { createStatusBarItem: () => ({ dispose() {} }) },
}));

const receipt = TaskReceipt.parse({
  spec: "demo", root: ".kiro/specs", task: "5.9", title: "excluded-title", executor: "mermaide", outcome: "failed", sessionId: "ses_00000000000000000000000000", model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1,
  attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "failed", checks: [{ name: "test", command: "excluded-historical-command", scope: "full", status: "failed", exitCode: 1, durationMs: 1, output: "excluded-check-output", sandboxed: true }], startedAt: "2026-11-02T00:00:00.000Z", durationMs: 1 }],
  verification: "failed", changedFiles: ["excluded-private-source"], hooks: { pre: { decision: "run", reason: "excluded-hook-reason", hooks: ["excluded-hook-name"] }, post: null }, reason: "excluded-reason", attentionId: null, startedAt: "2026-11-02T00:00:00.000Z", at: "2026-11-02T00:00:01.000Z", durationMs: 1,
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
const identity: NonNullable<SpecMapNode["details"]> = { command: "npm run check", platform: "darwin arm64", outcome: "failed", evidenceId: "e".repeat(64), approvedInputs: { requirements: "a".repeat(64), design: null }, checkedInputs: { tasks: "b".repeat(64) }, sourceRevision: "revision-123", sourceSha256: "c".repeat(64) };

describe("Spec Map receipt preview admission", () => {
  it("shows only the requested receipt identity and admitted metadata, without historical content", () => {
    const markdown = mapReceiptMarkdown(receipt, identity, t);
    for (const value of ["demo", ".kiro/specs", "5.9", receipt.startedAt, "npm run check", "darwin arm64", "revision-123", "a".repeat(64), "b".repeat(64), "c".repeat(64), "e".repeat(64)]) expect(markdown).toContain(value);
    expect(markdown).not.toContain("excluded-");
    expect(markdown).toContain("Historical output and file lists are omitted");
  });

  it("does not fall back to raw historical content when admitted identity is unavailable", () => {
    const markdown = mapReceiptMarkdown(receipt, null, t);
    expect(markdown).not.toContain("excluded-");
    expect(markdown).toContain("5.9");
    expect(markdown).toContain("null");
  });

  it("keeps commands containing Markdown fences inside a single metadata code block", () => {
    const markdown = mapReceiptMarkdown(receipt, { ...identity, command: "````\n# Embedded command heading\n```" }, t);
    const html = renderToStaticMarkup(<Markdown>{markdown}</Markdown>);
    expect(html.match(/<pre>/g)).toHaveLength(1);
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toContain("Embedded command heading");
    expect(html).not.toContain("excluded-");
  });

  it("keeps open previews of separate checks and the full receipt on separate document URIs", async () => {
    const taskUi = registerSpecTasks({
      t, log: () => {},
      call: async (route) => {
        expect(route).toBe("listTaskReceipts");
        return { ok: true, value: { receipts: [receipt] } };
      },
    });
    ui.open.mockClear();
    try {
      await taskUi.showReceipt(receipt, { ...identity, diagnostic: "loopback_listener_denied" });
      await taskUi.showReceipt(receipt, { ...identity, command: "npm run lint", outcome: "timeout" });
      await ui.commands.get("mermaide.specs.showReceipt")!({ spec: { id: receipt.spec, root: receipt.root }, task: { id: receipt.task } });

      const uris = ui.open.mock.calls.map(([, uri]) => uri);
      expect(new Set(uris.map(uri => uri.toString())).size).toBe(3);
      const [denial, timeout, full] = uris.map(uri => ui.read!(uri));
      expect(denial).toContain("reported a denied loopback listener");
      expect(denial).not.toContain("excluded-");
      expect(timeout).toContain("The check timed out.");
      expect(timeout).not.toContain("excluded-");
      expect(full).toContain("excluded-check-output");
      expect(full).toContain("excluded-private-source");
    } finally { taskUi.disposable.dispose(); }
  });

  it.each([
    { status: "failed", exitCode: 1, diagnostic: "loopback_listener_denied", message: "The sandboxed check reported a denied loopback listener." },
    { status: "timeout", exitCode: 124, diagnostic: undefined, message: "The check timed out." },
  ] as const)("shows the admitted $status check diagnostic without historical output", ({ status, exitCode, diagnostic, message }) => {
    const attempt = receipt.attemptResults[0]!;
    const check = {
      ...attempt.checks[0]!, command: "npm run check", status, exitCode, diagnostic,
      output: "excluded-check-output\nError: listen EPERM: operation not permitted 127.0.0.1",
    };
    const run = TaskReceipt.parse({ ...receipt, attemptResults: [{ ...attempt, checks: [check] }] });
    const map = SpecMapSnapshot.parse(buildSpecMap({
      spec: run.spec, root: run.root, receipts: [run], query: { task: run.task },
      documents: { tasks: { file: ".kiro/specs/demo/tasks.md", text: "- [ ] 5.9 Work\n" } },
    }));
    const taskDetails = map.nodes.find(node => node.id === "task:5.9")?.details;
    const checkDetails = map.nodes.find(node => node.kind === "evidence")?.details;
    expect(checkDetails).toMatchObject({ outcome: status });
    expect(checkDetails?.diagnostic).toBe(diagnostic);
    expect(taskDetails?.diagnostic).toBe(diagnostic);

    const markdown = mapReceiptMarkdown(run, checkDetails ?? null, t);
    expect(markdown).toContain(message);
    expect(markdown).not.toContain("excluded-");
    expect(markdown).not.toContain("listen EPERM");
    if (diagnostic === undefined) expect(markdown).not.toContain("denied loopback listener");
    else expect(mapReceiptMarkdown(run, taskDetails ?? null, t)).toContain(message);
  });
});
