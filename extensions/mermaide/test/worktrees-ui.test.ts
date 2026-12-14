import { afterEach, expect, it, vi } from "vitest";
import type { CoreCall } from "../src/chat/store.ts";

const ui = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), providers: new Map<string, { provideTextDocumentContent(uri: { toString(): string }): string }>(), picks: [] as unknown[], inputs: [] as string[], confirm: vi.fn(), notice: vi.fn(), error: vi.fn(), execute: vi.fn(), terminal: vi.fn(), show: vi.fn(), documents: [] as string[] }));
vi.mock("vscode", () => ({
  commands: { registerCommand: (name: string, run: () => Promise<void>) => { ui.commands.set(name, run); return { dispose: () => ui.commands.delete(name) }; }, executeCommand: ui.execute },
  Disposable: { from: (...items: { dispose(): void }[]) => ({ dispose: () => items.forEach(item => item.dispose()) }) },
  Uri: { parse: (value: string) => ({ scheme: value.split(":")[0], toString: () => value }), file: (value: string) => ({ fsPath: value, scheme: "file" }) },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_match, n: string) => String(args[Number(n)])) },
  window: { showQuickPick: async (items: unknown[]) => { const selected = ui.picks.shift(); return typeof selected === "number" ? items[selected] : selected; }, showInputBox: async () => ui.inputs.shift(), showWarningMessage: ui.confirm, showInformationMessage: ui.notice, showErrorMessage: ui.error, showTextDocument: ui.show, createTerminal: ui.terminal },
  workspace: { registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: { toString(): string }): string }) => { ui.providers.set(scheme, provider); return { dispose: () => ui.providers.delete(scheme) }; }, openTextDocument: async (uri: { scheme: string; toString(): string }) => { const text = ui.providers.get(uri.scheme)!.provideTextDocumentContent(uri); ui.documents.push(text); return { getText: () => text }; } },
}));
import { registerWorktrees } from "../src/worktrees/ui.ts";

const id = `wt_${"a".repeat(32)}`;
const task = { id, spec: "shop", task: "1", branch: "mermaide/shop/1", base: "1".repeat(40), root: "/fixture/owned", status: "in_review", portBase: 3000, environment: { PORT: "3000", MERMAIDE_PORT_BASE: "3000" }, createdAt: "2026-11-04T00:00:00.000Z", error: null, mergedCommit: null };
const review = { id, reviewHash: "a".repeat(64), base: task.base, sourceHead: task.base, taskTree: "2".repeat(40), destinationHead: task.base, destinationBranch: "main", sourceIndexHash: "3".repeat(64), destinationIndexHash: "4".repeat(64), files: [{ path: "hello.txt", status: "M", beforeMode: "100644", afterMode: "100644", before: task.base, after: "2".repeat(40), binary: false }], patch: "--- a/hello.txt\n+++ b/hello.txt\n+reviewed\n", conflicts: [], overlaps: [], problems: [], canMerge: true };
const disposables: { dispose(): void }[] = [];
afterEach(() => { disposables.splice(0).forEach(value => value.dispose()); ui.commands.clear(); ui.providers.clear(); ui.picks.length = 0; ui.inputs.length = 0; ui.documents.length = 0; vi.clearAllMocks(); });

it("opens a read-only review before enabling an explicitly confirmed exact-hash merge", async () => {
  const calls: { route: string; request: unknown }[] = [];
  const call: CoreCall = async (route, request) => { calls.push({ route, request }); return { ok: true, value: route === "listWorktrees" ? { settings: { concurrency: 3, basePort: 3000 }, tasks: [task] } : route === "getWorktreeReview" ? review : { commit: "5".repeat(40), retained: true, cleanupReason: null } }; };
  disposables.push(registerWorktrees(call));
  ui.picks.push(0); await ui.commands.get("mermaide.worktrees.merge")!();
  expect(ui.documents[0]).toContain("+reviewed"); expect(ui.documents[0]).toContain("main"); expect(calls.filter(value => value.route === "mergeWorktree")).toHaveLength(0);
  ui.picks.push(0, 1, 0); ui.confirm.mockResolvedValueOnce("Merge");
  await ui.commands.get("mermaide.worktrees.merge")!();
  expect(calls.find(value => value.route === "mergeWorktree")).toEqual({ route: "mergeWorktree", request: { params: { id }, body: { reviewHash: review.reviewHash, mode: "squash", keep: true, reviewed: true } } });
});

it("opens only a freshly listed root and starts an idle terminal with its assigned ports", async () => {
  const call: CoreCall = async () => ({ ok: true, value: { settings: { concurrency: 3, basePort: 3000 }, tasks: [task] } });
  const show = vi.fn(); ui.terminal.mockReturnValue({ show }); disposables.push(registerWorktrees(call));
  ui.picks.push(0); await ui.commands.get("mermaide.worktrees.open")!();
  expect(ui.execute).toHaveBeenCalledWith("vscode.openFolder", { fsPath: task.root, scheme: "file" }, true);
  ui.picks.push(0); await ui.commands.get("mermaide.worktrees.terminal")!();
  expect(ui.terminal).toHaveBeenCalledWith({ name: "Task shop/1", cwd: task.root, env: task.environment }); expect(show).toHaveBeenCalledWith(false);
});

it("preserves a stale task for fresh review after Core refuses a merge and does not retry", async () => {
  let merges = 0;
  const call: CoreCall = async route => {
    if (route === "mergeWorktree") { merges++; return { ok: false, error: { status: 409, code: "conflict", message: "The task or destination changed after review." } }; }
    return { ok: true, value: route === "listWorktrees" ? { settings: { concurrency: 3, basePort: 3000 }, tasks: [task] } : review };
  };
  disposables.push(registerWorktrees(call)); ui.picks.push(0); await ui.commands.get("mermaide.worktrees.review")!();
  ui.picks.push(0, 0, 0); ui.confirm.mockResolvedValueOnce("Merge"); await ui.commands.get("mermaide.worktrees.merge")!();
  expect(merges).toBe(1); expect(ui.error).toHaveBeenCalledWith("The task or destination changed after review.");
  ui.picks.push(0); await ui.commands.get("mermaide.worktrees.merge")!(); expect(merges).toBe(1); expect(ui.documents).toHaveLength(2);
});
