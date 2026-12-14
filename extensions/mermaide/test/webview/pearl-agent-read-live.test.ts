import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Session, Turn } from "@mermaide/protocol";
import { startCore, until, type Cleanup, type FakeReply } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
it("keeps custom-agent read denials on file references inside a Pearl steering resource", async () => {
  const replies: FakeReply[] = [{ pieces: [], toolCalls: [{ id: "list", name: "pearls", args: { action: "list" } }] }, { pieces: ["Listed"] }];
  const core = await startCore(cleanups, { replies, files: {
    "denied.txt": "AGENT_RESTRICTED_INLINE_CANARY",
    ".mermaide/agents/restricted.md": "---\nname: restricted\ndescription: Read with a scoped denial\ntools: [read]\npermissions:\n  - kind: read\n    pattern: denied.txt\n    decision: deny\n---\nRead only permitted resources.\n",
    ".mermaide/pearls/kit/PEARL.md": "---\nname: kit\ndescription: Reviewed guidance\nkeywords: [guide]\n---\n",
    ".mermaide/pearls/kit/steering/guide.md": "---\ninclusion: manual\n---\n#[[file:denied.txt]]\n",
  } });
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } }); if (!created.ok) throw new Error(created.error.message); const session = Session.parse(created.value);
  const terminal = new Set<string>(); core.bridge.onEvent(event => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && ["completed", "failed", "interrupted"].includes(data.to ?? "") && data.turnId) terminal.add(data.turnId); });
  const run = async () => { const started = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Load reviewed guidance", agent: "restricted" } }); if (!started.ok) throw new Error(started.error.message); const turn = Turn.parse(started.value); await until(() => terminal.has(turn.id), "the restricted Pearl read turn"); };
  await run();
  const body = core.bodies[1] as { messages: { role: string; content: string }[] };
  const revision = body.messages.filter(message => message.role === "tool").map(message => message.content).join("\n").match(/"revision":"([a-f0-9]{64})"/)?.[1]; expect(revision).toBeTruthy();
  replies.push({ pieces: [], toolCalls: [{ id: "guide", name: "pearls", args: { action: "readSteering", name: "kit", revision, resource: "guide" } }] }, { pieces: ["Read permitted guidance"] });
  await run();
  expect(JSON.stringify(core.bodies.at(-1))).not.toContain("AGENT_RESTRICTED_INLINE_CANARY");
  expect(JSON.stringify(core.bodies.at(-1))).toContain("was not inlined");
}, 30_000);
