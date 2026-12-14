import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Message } from "../../webview/chat/Message.tsx";
import { ChatDecisionsContext } from "../../webview/decisions/chat.ts";
import type { HostChannel } from "../../webview/shared/host.ts";
import { decisionFixture } from "./support/decision-fixture.ts";

it("attaches a stored decision only to the exact turn and ordinal, including after rewind", async () => {
  const row = await decisionFixture({ workspaceHash: "workspace", sessionId: "session", turnId: "old-turn", messageId: "old-turn:1" });
  const render = (turnId: string, ordinal: number, sessionId = "session") => renderToStaticMarkup(<ChatDecisionsContext.Provider value={{ host: {} as HostChannel, sessionId, records: [row] }}><Message labelId="label" message={{ id: "message", turnId, ordinal, role: "assistant", parts: [{ type: "text", text: "Reply" }], state: "completed", error: null }} /></ChatDecisionsContext.Provider>);
  expect(render("old-turn", 1)).toContain("Decision details");
  expect(render("old-turn", 0)).not.toContain("Decision details");
  expect(render("new-turn", 1)).not.toContain("Decision details");
  expect(render("old-turn", 1, "another-session")).not.toContain("Decision details");
});
