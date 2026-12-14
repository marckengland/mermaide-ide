import { createServer } from "node:http";
import { Session, Turn, ResearchSources, SessionExport, createClient } from "@mermaide/protocol";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";

const prompt = "Packaged research smoke: fetch the isolated local guide and cite it.";
let pageUrl;
export function researchReply(raw) {
  let body; try { body = JSON.parse(raw); } catch { return; }
  if (!pageUrl || !body.messages?.some(message => message.role === "user" && message.content === prompt)) return;
  if (body.messages.some(message => message.role === "tool" && message.tool_call_id === "research-smoke-fetch")) return { delta: { role: "assistant", content: `Local guide verified. [Source](${pageUrl})` }, finish: "stop" };
  return { delta: { role: "assistant", tool_calls: [{ index: 0, id: "research-smoke-fetch", type: "function", function: { name: "webfetch", arguments: JSON.stringify({ url: pageUrl }) } }] }, finish: "tool_calls" };
}

/** Packaged Core, converter, authenticated source history, and actual chat rendering. No paid calls. */
export async function verifyResearch({ workbench, workspace, dataDir, check, waitFor, runCommand, connectWebview, modelCalls }) {
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace))); if (!run) throw new Error("Research smoke has no owning Core.");
  const attached = await requestAttachCredentials({ dataDir, run }), client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  const call = async (route, request = {}) => { const value = await client.call(route, request); if (!value.ok) throw new Error(value.error.message); return value.value; };
  let requests = 0, chat;
  const server = createServer((_req, res) => { requests++; res.writeHead(200, { "content-type": "text/html" }); res.end(`<html><head><title>Packaged local guide</title></head><body><article><h1>Packaged local guide</h1><p>${"Readable research fixture content. ".repeat(40)}</p><p hidden>research-hidden-canary</p><p>research-untrusted-canary</p></article></body></html>`); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (!address || typeof address === "string") throw new Error("No research fixture port."); pageUrl = `http://127.0.0.1:${address.port}/guide`;
  try {
    const before = modelCalls(), session = Session.parse(await call("createSession", { body: { title: "Packaged research", model: "fake/model-1", agent: "build", mode: "autopilot" } }));
    await runCommand(workbench, "Mermaide: Focus on Chat View"); chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30_000); if (!chat) throw new Error("Research chat did not open.");
    await chat.postMessage({ type: "chat.select", sessionId: session.id });
    if (!await waitFor(() => chat.evaluate(`document.querySelector('.session-tab[aria-selected="true"]')?.id===${JSON.stringify("session-tab-" + session.id)}`), 15_000)) throw new Error("Research session was not selected.");
    check(requests === 0 && modelCalls() === before, "packaged research makes no request before a user turn");
    const turn = Turn.parse(await call("createTurn", { params: { id: session.id }, body: { prompt } }));
    if (!await waitFor(async () => {
      const current = Turn.parse(await call("getTurn", { params: { id: turn.id } }));
      if (current.state === "awaiting_user") {
        const cards = (await call("listAttention", { query: { session: session.id } })).attention;
        const card = cards.find(card => card.kind === "permission" && card.status === "pending" && card.detail.toolName === "webfetch" && card.detail.args?.url === pageUrl);
        if (card) await call("answerAttention", { params: { id: card.id }, body: { optionId: "allow" } });
      }
      return current.state === "completed";
    }, 30_000)) throw new Error("Packaged research turn did not complete.");
    const sources = ResearchSources.parse(await call("listResearchSources", { params: { id: session.id } }));
    check(sources.sources.length === 1 && sources.sources[0].url === pageUrl && sources.sources[0].turnId === turn.id && requests === 1, "packaged local extraction saves the exact host-owned turn source once");
    const history = SessionExport.parse(await call("exportSession", { params: { id: session.id }, query: { format: "json" } })).content;
    check(history.includes("research-untrusted-canary") && history.includes("untrusted_context") && !history.includes("research-hidden-canary"), "packaged converter removes hidden text and labels fetched content as untrusted");
    check(Boolean(await waitFor(() => chat.evaluate(`[...document.querySelectorAll(".research-sources a")].some(node => node.href === ${JSON.stringify(pageUrl)})`), 15_000)), "packaged chat renders the persisted Sources link");
    const other = Session.parse(await call("createSession", { body: { title: "Research isolation" } })); await chat.postMessage({ type: "chat.select", sessionId: other.id });
    if (!await waitFor(() => chat.evaluate("!document.querySelector('.research-sources')"), 10_000)) throw new Error("Sources leaked into another session.");
    await chat.postMessage({ type: "chat.select", sessionId: session.id });
    check(Boolean(await waitFor(() => chat.evaluate("document.querySelector('.research-sources')?.textContent.includes('Packaged local guide')"), 15_000)), "packaged source history reloads after selecting the original session");
    check(modelCalls() === before + 2 && requests === 1, "packaged source reads and replay add no model or page request");
  } finally { pageUrl = undefined; chat?.close(); await new Promise(resolve => server.close(resolve)); }
}
