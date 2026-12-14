// The VS Code side of workflows.ts (task 5.6): "Execute Plan", "Reproduce Bug", "Fix Bug", and
// "Stop Bug Fix" with quick picks, modal confirmations, and input boxes, a status bar item for the
// Bug Fix run in progress, and a notice as each run ends. 5.7's Specs view replaces the picking.
import { SpecIdSchema, type EventEnvelope } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { CoreCall } from "../chat/store.ts";
import { specTarget, type CommandOutcome, type T } from "./tasks.ts";
import { BugfixProgress, executePlan, fixBug, reproduceBug, stopBugFix, type WorkflowCommandPorts } from "./workflows.ts";

export function registerSpecWorkflows(options: { readonly call: CoreCall; readonly t: T; readonly log: (line: string) => void }): { readonly disposable: vscode.Disposable; handle(event: EventEnvelope): void } {
  const { t } = options;
  const item = vscode.window.createStatusBarItem("mermaide.bugfix", vscode.StatusBarAlignment.Left, 96);
  item.name = t("Mermaide Bug Fix");
  item.command = "mermaide.specs.stopBugFix";
  const askText = (prompt: string, placeHolder: string) => vscode.window.showInputBox({ prompt, placeHolder, ignoreFocusOut: true, validateInput: (value) => (value.trim() === "" ? t("Describe the bug.") : null) });
  const ports: WorkflowCommandPorts = {
    call: options.call,
    pickSpec: async (specs, placeHolder) => (await vscode.window.showQuickPick(specs.map((spec) => ({ label: spec.id, description: spec.root, spec })), { placeHolder, ignoreFocusOut: true }))?.spec,
    pickBugfix: async (specs) => {
      const entries: (vscode.QuickPickItem & { readonly spec: (typeof specs)[number] | "new" })[] = [...specs.map((spec) => ({ label: spec.id, description: spec.root, spec })), { label: t("New Bug Fix spec…"), spec: "new" }];
      return (await vscode.window.showQuickPick(entries, { placeHolder: t("The bug to reproduce"), ignoreFocusOut: true }))?.spec;
    },
    confirm: async (message, action) => (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
    describeBug: async () => {
      const name = await vscode.window.showInputBox({
        prompt: t("A name for the Bug Fix spec (its folder)"),
        placeHolder: t("login-lockout"),
        ignoreFocusOut: true,
        validateInput: (value) => (SpecIdSchema.safeParse(value).success ? null : t("Lower-case letters, digits, dots, hyphens, and underscores.")),
      });
      if (name === undefined) return undefined;
      const bug = await askText(t("The bug: what happens, and what should happen instead"), t("Logging in with the right password fails after one wrong try"));
      return bug === undefined ? undefined : { name, bug: bug.trim() };
    },
    askBug: async (spec) => {
      const bug = await askText(t("The bug of {0}: what happens, and what should happen instead", spec.id), t("Logging in with the right password fails after one wrong try"));
      return bug?.trim();
    },
  };
  const report = async (work: Promise<CommandOutcome>): Promise<CommandOutcome> => {
    const outcome = await work;
    switch (outcome.kind) {
      case "cancelled":
      case "receipt":
        break;
      case "message":
        options.log(`[specs] ${outcome.message}`);
        void (outcome.level === "warning" ? vscode.window.showWarningMessage(outcome.message) : vscode.window.showInformationMessage(outcome.message));
        break;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
    return outcome;
  };
  const progress = new BugfixProgress({
    t,
    onStatus: (text) => {
      if (text === null) {
        item.hide();
        return;
      }
      item.text = `$(sync~spin) ${text}`;
      item.tooltip = t("Stop Bug Fix");
      item.show();
    },
    onNotice: (notice) => {
      options.log(`[specs] ${notice.message}`);
      void (notice.level === "warning" ? vscode.window.showWarningMessage(notice.message) : vscode.window.showInformationMessage(notice.message));
    },
  });
  const disposable = vscode.Disposable.from(
    item,
    vscode.commands.registerCommand("mermaide.specs.executePlan", (argument?: unknown) => report(executePlan(ports, t, specTarget(argument)))),
    vscode.commands.registerCommand("mermaide.specs.reproduceBug", (argument?: unknown) => report(reproduceBug(ports, t, specTarget(argument)))),
    vscode.commands.registerCommand("mermaide.specs.fixBug", (argument?: unknown) => report(fixBug(ports, t, specTarget(argument)))),
    vscode.commands.registerCommand("mermaide.specs.stopBugFix", () => report(stopBugFix(ports, t))),
  );
  return { disposable, handle: (event) => progress.handle(event) };
}
