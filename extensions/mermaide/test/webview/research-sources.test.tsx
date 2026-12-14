import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatSnapshot, SessionId, type ChatMessage, type EventEnvelope } from "@mermaide/protocol";
import { ChatStore, type CallResult } from "../../src/chat/store.ts";
import { Sources } from "../../webview/chat/Sources.tsx";
import { Message } from "../../webview/chat/Message.tsx";

const sid = SessionId.parse("ses_00000000000000000000000001"), other = SessionId.parse("ses_00000000000000000000000002"), turnId = "trn_00000000000000000000000001";
const source = { sessionId: sid, turnId, url: "https://example.test/guide", title: "<script>untrusted title</script>", kind: "page" as const, fetchedAt: "2026-11-06T00:00:00.000Z" };
const message: ChatMessage = { id: turnId + ":assistant", turnId, ordinal: 1, role: "assistant", parts: [{ type: "text", text: "A cited answer." }], state: "completed", error: null };
const event: EventEnvelope = { seq: 1, schemaVersion: 1, type: "session.sources", at: source.fetchedAt, data: { sessionId: sid } };
it("renders a named source list with escaped titles and ordinary HTTPS links", () => {
  const markup = renderToStaticMarkup(<Sources sources={[source]} />);
  expect(markup).toContain('aria-label="Sources"'); expect(markup).toContain('href="https://example.test/guide"');
  expect(markup).not.toContain("<script>"); expect(markup).toContain("&lt;script&gt;");
  expect(renderToStaticMarkup(<Sources sources={[]} />)).toBe("");
});
it("keeps a streamed thinking indicator current when Sources are shown below the reply", () => {
  const markup = renderToStaticMarkup(<Message message={{ ...message, state: "calling_model", parts: [{ type: "sources", sources: [source] }, { type: "reasoning", text: "Thinking about the source." }] }} labelId="research-reply" />);
  expect(markup).toContain("Thinking…"); expect(markup.indexOf("Thinking about the source.")).toBeLessThan(markup.indexOf('class="research-sources"'));
});
it("loads source metadata after invalidation and ignores a delayed reply from another session", async () => {
  const pending: ((value: CallResult) => void)[] = [];
  const store = new ChatStore({ call: async (route, request) => {
    expect(route).toBe("listResearchSources"); expect(request.params).toEqual({ id: sid });
    return new Promise(resolve => pending.push(resolve));
  } });
  store.store.setState({ activeSessionId: sid, messages: [message] }); store.handle(event);
  await expect.poll(() => pending.length).toBe(1); pending[0]!({ ok: true, value: { sources: [source] } });
  await expect.poll(() => store.state.messages[0]!.parts.some(part => part.type === "sources")).toBe(true);
  store.handle({ ...event, seq: 2 }); await expect.poll(() => pending.length).toBe(2);
  store.store.setState({ activeSessionId: other, messages: [] }); pending[1]!({ ok: true, value: { sources: [source] } });
  await new Promise(resolve => setTimeout(resolve, 0)); expect(store.state.messages).toEqual([]);
});
it("projects persisted source metadata into a valid strict chat wire snapshot", async () => {
  const store = new ChatStore({ call: async () => ({ ok: true, value: { sources: [source] } }) });
  store.store.setState({ activeSessionId: sid, messages: [message] }); store.handle(event);
  await expect.poll(() => store.state.messages[0]!.parts.some(part => part.type === "sources")).toBe(true);
  expect(ChatSnapshot.safeParse(store.state).success).toBe(true);
  expect(store.state.messages[0]!.parts.at(-1)).toEqual({ type: "sources", sources: [{ url: source.url, title: source.title, kind: source.kind }] });
});
