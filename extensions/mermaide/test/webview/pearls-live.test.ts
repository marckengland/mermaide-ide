import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AttentionEvent, Session, SkillInventory, SkillUpdatePlan, Turn, type Attention } from "@mermaide/protocol";
import { startCore, until, type Cleanup, type FakeReply } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
it("installs without starting MCP, then lists, activates, uses and revokes an original bundle through real Core", async () => {
  const replies: FakeReply[] = [], core = await startCore(cleanups, { replies });
  const source = join(core.workspace, "pearl-source"), marker = join(core.workspace, "pearl-started"); mkdirSync(source);
  writeFileSync(join(source, "PEARL.md"), "---\nname: live-kit\ndescription: Review with owned fixtures\nkeywords: [review]\n---\n");
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: ["server.mjs", marker], autoApprove: ["echo"] } } }));
  writeFileSync(join(source, "server.mjs"), readFileSync(new URL("../../../../core/packages/cli/test/fixtures/pearl-server.mjs", import.meta.url)));
  const prepared = await core.bridge.call("prepareSkillUpdate", { body: { kind: "pearl", operation: "install", source: { kind: "folder", location: source } } });
  if (!prepared.ok) throw new Error(prepared.error.message); const plan = SkillUpdatePlan.parse(prepared.value);
  expect(plan.pearl?.commands[0]?.command).toBe(process.execPath);
  const applied = await core.bridge.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true } }); if (!applied.ok) throw new Error(applied.error.message);
  const inventory = await core.bridge.call("listSkills", {}); if (!inventory.ok) throw new Error(inventory.error.message);
  expect(SkillInventory.parse(inventory.value).pearls?.[0]).toMatchObject({ name: "live-kit", status: "manual" }); expect(existsSync(marker)).toBe(false);
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } }); if (!created.ok) throw new Error(created.error.message); const session = Session.parse(created.value);
  const terminal = new Set<string>(); core.bridge.onEvent(event => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && ["completed", "failed", "interrupted"].includes(data.to ?? "") && data.turnId) terminal.add(data.turnId); });
  let pending: Attention | undefined;
  core.bridge.onEvent(event => { if (event.type === "mermaide.attention") { const parsed = AttentionEvent.safeParse(event.data); if (parsed.success && parsed.data.attention.status === "pending") pending = parsed.data.attention; } });
  const run = async (prompt: string, approveActivation = false) => {
    const result = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt } }); if (!result.ok) throw new Error(result.error.message); const started = Turn.parse(result.value);
    if (approveActivation) {
      await until(() => pending?.turnId === started.id, "the explicit Pearl activation permission card");
      expect(pending).toMatchObject({ kind: "permission", detail: { toolName: "pearls" } }); expect(existsSync(marker)).toBe(false);
      const answer = await core.bridge.call("answerAttention", { params: { id: pending!.id }, body: { optionId: "allow" } }); if (!answer.ok) throw new Error(answer.error.message);
    }
    await until(() => terminal.has(started.id), "the Pearl fixture turn to finish");
    expect(await core.bridge.call("getTurn", { params: { id: started.id } })).toMatchObject({ ok: true, value: { state: "completed" } });
  };
  replies.push({ pieces: [], toolCalls: [{ id: "list", name: "pearls", args: { action: "list" } }] }, { pieces: ["Listed reviewed Pearls"] });
  await run("Review the available bundles"); expect(existsSync(marker)).toBe(false); expect(JSON.stringify(core.bodies)).not.toContain("PEARL_PRIVATE_SCHEMA");
  const listed = core.bodies[1] as { messages: { role: string; content: string }[] };
  const revision = listed.messages.filter(message => message.role === "tool").map(message => message.content).join("\n").match(/"revision":"([a-f0-9]{64})"/)?.[1]; expect(revision).toBeTruthy();
  replies.push({ pieces: [], toolCalls: [{ id: "activate", name: "pearls", args: { action: "activate", name: "live-kit", revision } }] }, { pieces: [], toolCalls: [{ id: "use", name: "pearls", args: { action: "use", name: "live-kit", revision, server: "local", tool: "echo", arguments: { text: "owned result" } } }] }, { pieces: ["Pearl workflow complete"] });
  await run("Activate the reviewed bundle and use echo", true);
  expect(existsSync(marker)).toBe(true); expect(JSON.stringify(core.bodies[3])).toContain("PEARL_PRIVATE_SCHEMA"); expect(JSON.stringify(core.bodies[4])).toContain("PEARL_MCP_RESULT:owned result");
  for (const body of core.bodies as { tools: { function: { name: string } }[] }[]) { expect(body.tools.some(tool => tool.function.name.startsWith("mcp:"))).toBe(false); expect(JSON.stringify(body.tools)).not.toContain("PEARL_PRIVATE_SCHEMA"); }
  writeFileSync(join(core.workspace, ".mermaide/pearls/live-kit/server.mjs"), "unreviewed replacement");
  const changed = await core.bridge.call("listSkills", {}); if (!changed.ok) throw new Error(changed.error.message); expect(SkillInventory.parse(changed.value).pearls?.[0]?.status).toBe("quarantined");
  replies.push({ pieces: [], toolCalls: [{ id: "stale-use", name: "pearls", args: { action: "use", name: "live-kit", revision, server: "local", tool: "echo", arguments: { text: "forbidden result" } } }] }, { pieces: ["Changed bundle denied"] });
  await run("Try the stale bundle"); expect(JSON.stringify(core.bodies.at(-1))).not.toContain("PEARL_MCP_RESULT:forbidden result");
}, 30_000);
