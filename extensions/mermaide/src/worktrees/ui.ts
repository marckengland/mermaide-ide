import * as vscode from "vscode";
import { WorktreeInventory, WorktreeTaskResult, WorktreeReview, WorktreeMergeResult, WorktreeRemoveResult, WorktreeSettings, type WorktreeTask, type RouteId } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

/** Native commands share Core ownership; no webview gets worktree or Git mutation access. */
export function registerWorktrees(call: CoreCall): vscode.Disposable {
  const reviews = new Map<string, WorktreeReview>();
  const documents = new Map<string, string>();
  const t = vscode.l10n.t;
  const request = async (route: RouteId, input: Parameters<CoreCall>[1] = {}) => {
    const result = await call(route, input);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  const pick = async (id?: unknown): Promise<WorktreeTask | undefined> => {
    const inventory = WorktreeInventory.parse(await request("listWorktrees"));
    if (id !== undefined) {
      const task = typeof id === "string" ? inventory.tasks.find(task => task.id === id) : undefined;
      if (!task) throw new Error(t("That worktree is no longer available in this workspace."));
      return task;
    }
    if (!inventory.tasks.length) { await vscode.window.showInformationMessage(t("No task worktrees. Use Prepare Task Worktree first.")); return undefined; }
    const choice = await vscode.window.showQuickPick(inventory.tasks.map(task => ({ label: `${task.spec}/${task.task}`, description: task.status, detail: task.error ?? task.root ?? (task.status === "queued" ? t("Queued; waiting for capacity") : t("No task directory.")), task })), { title: t("Task Worktrees"), matchOnDescription: true, matchOnDetail: true });
    return choice?.task;
  };
  const showReview = async (task: WorktreeTask): Promise<void> => {
    const review = WorktreeReview.parse(await request("getWorktreeReview", { params: { id: task.id } }));
    const uri = vscode.Uri.parse(`mermaide-worktree-review:/${review.reviewHash}/Task-${task.spec}-${task.task}-${task.id}.diff`);
    const lines = [t("Task {0}/{1}", task.spec, task.task), t("Destination: {0} ({1})", review.destinationBranch, review.destinationHead), t("Review: {0}", review.reviewHash), "", t("Changed files: {0}", review.files.length), ...review.files.map(file => `${file.status} ${JSON.stringify(file.path)}${file.binary ? " (binary)" : ""}`), "", t("Conflicts: {0}", review.conflicts.length), ...review.conflicts.map(file => JSON.stringify(file)), t("Overlapping tasks: {0}", review.overlaps.length), ...review.overlaps.map(overlap => `${overlap.id}: ${overlap.paths.map(file => JSON.stringify(file)).join(", ")}`), ...review.problems, "", review.patch];
    documents.set(uri.toString(), lines.join("\n"));
    while (documents.size > 5) documents.delete(documents.keys().next().value!);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    reviews.delete(task.id); reviews.set(task.id, review);
    while (reviews.size > 5) reviews.delete(reviews.keys().next().value!);
  };
  const provider = vscode.workspace.registerTextDocumentContentProvider("mermaide-worktree-review", { provideTextDocumentContent: uri => documents.get(uri.toString()) ?? t("This review expired. Run Review Task Worktree again.") });
  const command = (name: string, run: (id?: unknown) => Promise<void>) => vscode.commands.registerCommand(`mermaide.worktrees.${name}`, async (id?: unknown) => {
    try { await run(id); } catch (error) { await vscode.window.showErrorMessage(error instanceof Error ? error.message : t("The task worktree operation failed.")); }
  });
  return vscode.Disposable.from(provider, { dispose: () => { reviews.clear(); documents.clear(); } },
    command("prepare", async () => {
      const spec = await vscode.window.showInputBox({ title: t("Prepare Task Worktree"), prompt: t("Spec or task group ID. Uses committed HEAD; dirty files are not copied."), ignoreFocusOut: true }); if (spec === undefined) return;
      const task = await vscode.window.showInputBox({ title: t("Prepare Task Worktree"), prompt: t("Task ID"), ignoreFocusOut: true }); if (task === undefined) return;
      const result = WorktreeTaskResult.parse(await request("prepareWorktree", { body: { spec, task } }));
      if (result.task.error) throw new Error(result.task.error);
      await vscode.window.showInformationMessage(t("Task {0}/{1}: {2}. Use Open Task Worktree or Open Task Terminal.", spec, task, result.task.status));
    }),
    command("open", async id => { const task = await pick(id); if (!task) return; if (!task.root) throw new Error(t("This task has no worktree directory yet.")); await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(task.root), true); }),
    command("terminal", async () => { const task = await pick(); if (!task) return; if (!task.root) throw new Error(t("This task has no worktree directory yet.")); vscode.window.createTerminal({ name: t("Task {0}/{1}", task.spec, task.task), cwd: task.root, env: task.environment }).show(false); }),
    command("complete", async () => { const task = await pick(); if (!task) return; const result = WorktreeTaskResult.parse(await request("completeWorktree", { params: { id: task.id }, body: {} })); reviews.delete(task.id); await vscode.window.showInformationMessage(t("Task {0}/{1}: {2}. This does not certify tests or mark the spec task complete.", task.spec, task.task, result.task.status)); }),
    command("review", async id => { const task = await pick(id); if (task) await showReview(task); }),
    command("merge", async id => {
      const task = await pick(id); if (!task) return;
      const review = reviews.get(task.id);
      if (!review) { await showReview(task); await vscode.window.showInformationMessage(t("Read the task review, then run Merge Task Worktree again.")); return; }
      if (!review.canMerge || review.conflicts.length || review.problems.length) throw new Error(t("Resolve the reported conflicts or problems, then review this task again."));
      const mode = await vscode.window.showQuickPick([{ label: t("Merge commit"), mode: "merge" as const }, { label: t("Squash commit"), mode: "squash" as const }], { title: t("Merge Task Worktree") }); if (!mode) return;
      const cleanup = await vscode.window.showQuickPick([{ label: t("Keep worktree"), keep: true }, { label: t("Remove if safe"), keep: false }], { title: t("After the merge") }); if (!cleanup) return;
      const approved = await vscode.window.showWarningMessage(t("Merge reviewed task {0}/{1} into {2}? This creates a local Git commit authored by Mermaide. Changed state will require a new review.", task.spec, task.task, review.destinationBranch), { modal: true }, t("Merge")); if (approved !== t("Merge")) return;
      reviews.delete(task.id);
      const result = WorktreeMergeResult.parse(await request("mergeWorktree", { params: { id: task.id }, body: { reviewHash: review.reviewHash, mode: mode.mode, keep: cleanup.keep, reviewed: true } }));
      await vscode.window.showInformationMessage(t("Merged {0}. {1}", result.commit, result.cleanupReason ?? (result.retained ? t("Worktree retained.") : t("Worktree removed."))));
    }),
    command("remove", async () => {
      const task = await pick(); if (!task) return;
      const review = reviews.get(task.id);
      if (task.root && !review) { await showReview(task); await vscode.window.showInformationMessage(t("Read the task review, then run Remove Task Worktree again.")); return; }
      const approved = await vscode.window.showWarningMessage(t("Remove task {0}/{1} if safe? Unmerged or extra files will be retained.", task.spec, task.task), { modal: true }, t("Remove")); if (approved !== t("Remove")) return;
      reviews.delete(task.id);
      const result = WorktreeRemoveResult.parse(await request("removeWorktree", { params: { id: task.id }, body: review ? { reviewHash: review.reviewHash, reviewed: true } : {} }));
      await vscode.window.showInformationMessage(result.removed ? t("Task worktree removed.") : result.reason ?? t("Task worktree retained."));
    }),
    command("settings", async () => {
      const current = WorktreeInventory.parse(await request("listWorktrees")).settings;
      const concurrency = await vscode.window.showInputBox({ title: t("Task Worktree Settings"), prompt: t("Concurrent ready worktrees (1–32)"), value: String(current.concurrency) }); if (concurrency === undefined) return;
      const basePort = await vscode.window.showInputBox({ title: t("Task Worktree Settings"), prompt: t("Base port (1024–65526); each task claims ten ports"), value: String(current.basePort) }); if (basePort === undefined) return;
      const settings = WorktreeSettings.parse({ concurrency: Number(concurrency), basePort: Number(basePort) });
      await request("putWorktreeSettings", { body: settings }); await vscode.window.showInformationMessage(t("Task worktree settings saved."));
    }),
  );
}
