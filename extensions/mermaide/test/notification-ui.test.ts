import { afterEach, expect, it, vi } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
const ui = vi.hoisted(() => ({ enabled: true, focused: false, command: vi.fn(async () => ({ supported: true, clicked: true })), information: vi.fn(async () => undefined) }));
vi.mock("vscode", () => ({
  commands: { executeCommand: ui.command },
  workspace: { getConfiguration: () => ({ get: () => ui.enabled }) },
  window: { get state() { return { focused: ui.focused }; }, showInformationMessage: ui.information },
  l10n: { t: (text: string) => text },
}));
import { createSessionNotifications } from "../src/notifications/ui.ts";
afterEach(() => { vi.clearAllMocks(); ui.enabled = true; ui.focused = false; });

it("routes generic background notices through the packaged bridge and opens only the owning session", async () => {
  const id = SessionId.parse("ses_00000000000000000000000001"), turn = TurnId.parse("trn_00000000000000000000000001"), opened: string[] = [];
  const call = vi.fn(async () => ({ ok: true as const, value: { goal: null } }));
  const notifications = createSessionNotifications(async (session) => { opened.push(session); }, call);
  const at = new Date(Date.now() + 1).toISOString();
  notifications.handle({ seq: 1, schemaVersion: 1, at, type: "turn.state", data: { sessionId: id, turnId: turn, from: null, to: "calling_model" } });
  notifications.handle({ seq: 2, schemaVersion: 1, at, type: "turn.state", data: { sessionId: id, turnId: turn, from: "calling_model", to: "completed", reason: "private source content" } });
  await notifications.idle();
  expect(call).toHaveBeenCalledWith("getSessionGoal", { params: { id } });
  expect(ui.command).toHaveBeenCalledExactlyOnceWith("_mermaide.notifications.show", { kind: "complete", key: `turn:${turn}` });
  expect(ui.information).toHaveBeenCalledExactlyOnceWith("A Mermaide session has completed.", "Open session");
  expect(opened).toEqual([id]); expect(JSON.stringify(ui.command.mock.calls)).not.toContain("private");
  notifications.dispose();
});
