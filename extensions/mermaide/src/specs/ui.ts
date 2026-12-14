// The VS Code side of tasks.ts (task 5.5): the spec task commands with quick picks, a status bar
// item for the run in progress, a notice with "Show Receipt" as each task finishes, and receipts
// shown as a read-only markdown preview. 5.7's Specs view replaces the picking with its tree.
import { createHash } from "node:crypto";
import { SpecRunState, type SessionId, type EventEnvelope, type PropertyTestOffer, type SpecMapNode, type TaskReceipt } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { CoreCall } from "../chat/store.ts";
import { selectExternalTaskAgent } from "../external-agents.ts";
import { offerPropertyTests, outcomeLabel, receiptMarkdown, runAllTasks, runTask, showTaskReceipt, specTarget, stopTaskRun, TaskProgress, type CommandOutcome, type T, type TaskCommandPorts, type TaskLine } from "./tasks.ts";

import { mapReceiptMarkdown } from "./map-receipt.ts";

export const TASK_RECEIPT_SCHEME = "mermaide-task-receipt";

/** The receipts shown, served read-only to the markdown preview. */
class ReceiptDocuments implements vscode.TextDocumentContentProvider {
  readonly #contents = new Map<string, string>();
  readonly #changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.#changed.event;
  set(receipt: TaskReceipt, markdown: string, identity?: SpecMapNode["details"]): vscode.Uri {
    const variant = identity === undefined ? "" : "-map-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const uri = vscode.Uri.from({ scheme: TASK_RECEIPT_SCHEME, path: `/${receipt.root}/${receipt.spec}/${receipt.task}-${receipt.sessionId}-${receipt.startedAt.replace(/[:.]/g, "-")}${variant}.md` });
    this.#contents.set(uri.toString(), markdown);
    this.#changed.fire(uri);
    return uri;
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.#contents.get(uri.toString()) ?? "";
  }
  dispose(): void {
    this.#changed.dispose();
  }
}

function taskItem(task: TaskLine, t: T): vscode.QuickPickItem & { readonly task: TaskLine } {
  const notes = [task.status === "in_progress" ? t("in progress") : null, task.optional ? t("optional") : null].filter((note) => note !== null);
  return { label: `${"  ".repeat(task.depth)}${task.id} ${task.title}`, description: notes.join(", "), task };
}

export function registerSpecTasks(options: { readonly call: CoreCall; readonly t: T; readonly log: (line: string) => void; readonly openSession?: (id: SessionId) => Promise<void> }): { readonly disposable: vscode.Disposable; handle(event: EventEnvelope): void; showReceipt(receipt: TaskReceipt, identity?: SpecMapNode["details"]): Promise<void> } {
  const { t } = options;
  const documents = new ReceiptDocuments();
  const item = vscode.window.createStatusBarItem("mermaide.specTasks", vscode.StatusBarAlignment.Left, 97);
  item.name = t("Mermaide Spec Tasks");
  item.command = "mermaide.specs.stopTasks";
  const ports: TaskCommandPorts = {
    call: options.call,
    pickSpec: async (specs, placeHolder) => (await vscode.window.showQuickPick(specs.map((spec) => ({ label: spec.id, description: spec.root, spec })), { placeHolder, ignoreFocusOut: true }))?.spec,
    pickTask: async (tasks) => (await vscode.window.showQuickPick(tasks.map((task) => taskItem(task, t)), { placeHolder: t("The task to run"), matchOnDescription: true, ignoreFocusOut: true }))?.task,
    pickReceipt: async (receipts) =>
      (await vscode.window.showQuickPick(receipts.map((receipt) => ({ label: `${receipt.task} ${receipt.title}`, description: t("{0}, {1}", outcomeLabel(receipt.outcome, t), receipt.at), receipt })), { placeHolder: t("The receipt to show"), ignoreFocusOut: true }))?.receipt,
    pickOffers: async (offers) => {
      const picked = await vscode.window.showQuickPick(
        offers.map((offer) => ({ label: t("Criterion {0}", offer.criterion), description: offer.framework ? t("\"{0}\", with {1}", offer.phrase, offer.framework) : t("\"{0}\"", offer.phrase), detail: offer.text, offer })),
        { placeHolder: t("The criteria to add a property-test task for"), canPickMany: true, matchOnDetail: true, ignoreFocusOut: true },
      );
      return picked?.map((entry): PropertyTestOffer => entry.offer);
    },
  };
  const showReceipt = async (receipt: TaskReceipt, markdown: string, identity?: SpecMapNode["details"]) => {
    const uri = documents.set(receipt, markdown, identity);
    await vscode.commands.executeCommand("markdown.showPreview", uri);
  };
  const report = async (work: Promise<CommandOutcome>): Promise<CommandOutcome> => {
    const outcome = await work;
    switch (outcome.kind) {
      case "cancelled":
        break;
      case "message":
        options.log(`[specs] ${outcome.message}`);
        void (outcome.level === "warning" ? vscode.window.showWarningMessage(outcome.message) : vscode.window.showInformationMessage(outcome.message));
        break;
      case "receipt":
        await showReceipt(outcome.receipt, outcome.markdown);
        break;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
    return outcome;
  };
  const progress = new TaskProgress({
    t,
    onStatus: (text) => {
      if (text === null) {
        item.hide();
        return;
      }
      item.text = `$(sync~spin) ${text}`;
      item.tooltip = t("Stop Task Run");
      item.show();
    },
    onNotice: (notice) => {
      options.log(`[specs] ${notice.message}`);
      const show = t("Show Receipt");
      const shown = notice.level === "warning" ? vscode.window.showWarningMessage(notice.message, show) : vscode.window.showInformationMessage(notice.message, show);
      void shown.then((answer) => {
        if (answer === show) void report(showTaskReceipt(ports, t, { spec: notice.spec, task: notice.task }));
      });
    },
  });
  const disposable = vscode.Disposable.from(
    item,
    documents,
    vscode.workspace.registerTextDocumentContentProvider(TASK_RECEIPT_SCHEME, documents),
    vscode.commands.registerCommand("mermaide.specs.runTask", (argument?: unknown) => report(runTask(ports, t, specTarget(argument)))),
    vscode.commands.registerCommand("mermaide.specs.runTaskWith", async (argument?: unknown) => {
      try {
        const model = await selectExternalTaskAgent(options.call); if (!model) return;
        return await report(runTask(ports, t, specTarget(argument), { model, started: async (spec, task, initial) => {
          if (!options.openSession) return;
          let state = initial;
          for (let attempt = 0; attempt < 50; attempt++) {
            if (state.current?.task === task && state.current.sessionId) { await options.openSession(state.current.sessionId); return; }
            if (state.mode === null) return;
            await new Promise(resolve => setTimeout(resolve, 100));
            const result = await options.call("getSpecRun", { params: { id: spec.id }, query: { root: spec.root } }); if (!result.ok) return;
            state = SpecRunState.parse(result.value);
          }
        } }));
      } catch (error) { await vscode.window.showErrorMessage(t("External task: {0}", error instanceof Error ? error.message : String(error))); }
    }),
    vscode.commands.registerCommand("mermaide.specs.runAllTasks", (argument?: unknown) => report(runAllTasks(ports, t, specTarget(argument)))),
    vscode.commands.registerCommand("mermaide.specs.stopTasks", () => report(stopTaskRun(ports, t))),
    vscode.commands.registerCommand("mermaide.specs.showReceipt", (argument?: unknown) => {
      const target = specTarget(argument);
      return report(showTaskReceipt(ports, t, target ? { spec: target.spec, task: target.task ?? null } : undefined));
    }),
    vscode.commands.registerCommand("mermaide.specs.offerPropertyTests", (argument?: unknown) => report(offerPropertyTests(ports, t, specTarget(argument)))),
  );
  return {
    disposable,
    handle: (event) => progress.handle(event),
    showReceipt: (receipt, identity) => showReceipt(receipt, identity === undefined ? receiptMarkdown(receipt, t) : mapReceiptMarkdown(receipt, identity, t), identity),
  };
}
