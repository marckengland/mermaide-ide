import * as vscode from "vscode";
import { SessionNotifications, type NotificationKind } from "./controller.ts";
import { SessionGoalStatus, type SessionId } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

export const NATIVE_NOTIFICATION_COMMAND = "_mermaide.notifications.show";
export function createSessionNotifications(open: (id: SessionId) => Promise<void>, call: CoreCall): SessionNotifications {
  const message = (kind: NotificationKind) => kind === "attention" ? vscode.l10n.t("A Mermaide session needs your attention.") : vscode.l10n.t("A Mermaide session has completed.");
  return new SessionNotifications({
    enabled: () => vscode.workspace.getConfiguration("mermaide").get<boolean>("notifications.enabled", true),
    focused: () => vscode.window.state.focused,
    native: async (notice) => {
      try {
        const result: unknown = await vscode.commands.executeCommand(NATIVE_NOTIFICATION_COMMAND, notice);
        return typeof result === "object" && result !== null && "clicked" in result && result.clicked === true;
      } catch { return false; } // A regular VS Code host has no native bridge.
    },
    information: async (kind) => {
      const action = vscode.l10n.t("Open session");
      return await vscode.window.showInformationMessage(message(kind), action) === action;
    },
    open,
    goalStatus: async (id) => {
      const result = await call("getSessionGoal", { params: { id } });
      const parsed = result.ok ? SessionGoalStatus.safeParse(result.value) : undefined;
      if (!parsed?.success || parsed.data.goal !== null && parsed.data.goal.sessionId !== id) throw new Error("Goal status unavailable.");
      return parsed.data.goal;
    },
  });
}
