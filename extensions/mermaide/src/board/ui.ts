import * as vscode from "vscode";
import { BoardSnapshot } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import type { PanelHost, PanelSpec } from "../webviews/panels.ts";
import { BoardNotifications, boardMessage } from "./controller.ts";
import { NATIVE_NOTIFICATION_COMMAND } from "../notifications/ui.ts";

export function registerBoard(call: CoreCall, panels: PanelHost, enrich?: (route:import("@mermaide/protocol").RouteId,value:unknown)=>Promise<unknown>): { disposable: vscode.Disposable; notifications: BoardNotifications } {
  const panel: PanelSpec = {
    entry: "board", viewType: "mermaide.board", title: vscode.l10n.t("Mermaide Task Board"),
    grant: { routes: new Set(["getBoard", "queueBoardTasks", "stopBoardTask"]),...(enrich?{enrich}:{}) },
    onMessage: boardMessage(call, (command, id) => Promise.resolve(vscode.commands.executeCommand(command, id))),
  };
  const notifications = new BoardNotifications({
    enabled: () => vscode.workspace.getConfiguration("mermaide").get<boolean>("notifications.enabled", true), focused: () => vscode.window.state.focused,
    snapshot: async () => { const result = await call("getBoard", {}); if (!result.ok) throw new Error("Board unavailable."); return BoardSnapshot.parse(result.value); },
    show: async key => {
      try { const value: unknown = await vscode.commands.executeCommand(NATIVE_NOTIFICATION_COMMAND, { kind: "attention", key: "board:" + key }); return typeof value === "object" && value !== null && "clicked" in value && value.clicked === true; }
      catch { const open = vscode.l10n.t("Open Task Board"); return await vscode.window.showInformationMessage(vscode.l10n.t("A task worker has not reported progress. Open the board to inspect it."), open) === open; }
    },
    open: async () => { panels.show(panel); },
  });
  return { notifications, disposable: vscode.Disposable.from(vscode.commands.registerCommand("mermaide.board.open", () => panels.show(panel)), { dispose: () => notifications.dispose() }) };
}
