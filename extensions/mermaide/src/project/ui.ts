// "Mermaide: Review Project Commands" (task 5.4): the VS Code side of review.ts. The review is a
// read-only diff (nothing is written until the user confirms) with a notification to confirm,
// edit, or cancel; editing opens the text as an untitled JSON document, confirmed from a second
// notification and closed without a save prompt afterwards.
import * as vscode from "vscode";
import type { CoreCall } from "../chat/store.ts";
import { reviewProjectCommands, type ProjectReview, type ProjectReviewOutcome, type ReviewAnswer } from "./review.ts";

export const PROJECT_REVIEW_SCHEME = "mermaide-project-review";
type T = (message: string, ...args: (string | number)[]) => string;

/** The review's two sides, served to the diff editor. */
class ReviewDocuments implements vscode.TextDocumentContentProvider {
  readonly #contents = new Map<string, string>();
  #next = 0;
  add(label: string, content: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: PROJECT_REVIEW_SCHEME, path: `/${++this.#next}/${label.replace(/[\\/]/g, "_")}` });
    this.#contents.set(uri.toString(), content);
    return uri;
  }
  forget(uri: vscode.Uri): void {
    this.#contents.delete(uri.toString());
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.#contents.get(uri.toString()) ?? "";
  }
}

/** Close the tabs showing `uri` (a diff's right side, or a document), reverting an untitled one first so there's no save prompt. */
async function closeTabs(uri: vscode.Uri): Promise<void> {
  const document = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
  if (document?.isUntitled && document.isDirty) {
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  }
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      const shows = (input instanceof vscode.TabInputTextDiff && input.modified.toString() === uri.toString()) || (input instanceof vscode.TabInputText && input.uri.toString() === uri.toString());
      if (shows) await vscode.window.tabGroups.close(tab);
    }
  }
}

export function registerProjectReview(options: { readonly call: CoreCall; readonly t: T; readonly log: (line: string) => void }): vscode.Disposable {
  const { t } = options;
  const documents = new ReviewDocuments();
  const review = async (shown: ProjectReview): Promise<ReviewAnswer> => {
    const left = documents.add(shown.left.label, shown.left.text);
    const right = documents.add(shown.right.label, shown.right.text);
    await vscode.commands.executeCommand("vscode.diff", left, right, t("Project commands: {0} ↔ {1}", shown.left.label, shown.right.label), { preview: true });
    const confirm = t("Confirm");
    const edit = t("Edit First");
    const answer = await vscode.window.showInformationMessage(shown.message, confirm, edit, t("Cancel"));
    await closeTabs(right);
    documents.forget(left);
    documents.forget(right);
    return answer === confirm ? "confirm" : answer === edit ? "edit" : "cancel";
  };
  const edit = async (text: string, problem: string | null): Promise<string | undefined> => {
    const document = await vscode.workspace.openTextDocument({ language: "json", content: text });
    await vscode.window.showTextDocument(document, { preview: false });
    const confirm = t("Confirm Edited Commands");
    const answer = await vscode.window.showInformationMessage(problem ? t("The edited project.json wasn't saved: {0}. Fix it, then confirm.", problem) : t("Edit the project commands, then confirm them."), confirm, t("Cancel"));
    const edited = document.getText();
    await closeTabs(document.uri);
    return answer === confirm ? edited : undefined;
  };
  const run = async (): Promise<ProjectReviewOutcome> => {
    const outcome = await reviewProjectCommands({ call: options.call, review, edit }, t);
    switch (outcome.kind) {
      case "saved":
        options.log(`[project] confirmed ${outcome.path}${outcome.written ? " (written)" : ""}`);
        vscode.window.setStatusBarMessage(outcome.written ? t("Project commands saved and confirmed.") : t("Project commands confirmed."), 3000);
        return outcome;
      case "conflict":
        void vscode.window.showWarningMessage(t("project.json wasn't saved: {0}", outcome.message));
        return outcome;
      case "failed":
        void vscode.window.showWarningMessage(t("The project commands weren't reviewed: {0}", outcome.message));
        return outcome;
      case "cancelled":
        return outcome;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  };
  return vscode.Disposable.from(vscode.workspace.registerTextDocumentContentProvider(PROJECT_REVIEW_SCHEME, documents), vscode.commands.registerCommand("mermaide.project.review", run));
}
