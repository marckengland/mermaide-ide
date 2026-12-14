import { afterEach, expect, it } from "vitest";
import { ArtifactContent, ArtifactList, Session } from "@mermaide/protocol";
import { startCore, until, type Cleanup } from "./support/live-core.ts";
const cleanups: Cleanup[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("saves an artifact through a real model tool, reopens it through Core and emits metadata only", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: [], toolCalls: [{ id: "artifact-call", name: "artifact", args: { action: "save", kind: "document", title: "Durable report", content: "# Artifact payload canary\nRetained across views." } }] }, { pieces: ["The report is saved."] }] });
  const events: unknown[] = [], stop = core.bridge.onEvent(event => { if (event.type === "session.artifacts") events.push(event); }); cleanups.push(stop);
  const created = await core.bridge.call("createSession", { body: { title: "Artifact session", model: "fake/model-1" } });
  expect(created.ok).toBe(true); if (!created.ok) throw new Error(created.error.message);
  const id = Session.parse(created.value).id;
  expect((await core.bridge.call("createTurn", { params: { id }, body: { prompt: "Save the report as a session artifact." } })).ok).toBe(true);
  await until(() => core.chat.state.messages.some(message => message.role === "assistant" && message.state === "completed"), "artifact model turn completion");
  const list = await core.bridge.call("listArtifacts", { params: { id } }); expect(list.ok).toBe(true); if (!list.ok) throw new Error(list.error.message);
  const artifacts = ArtifactList.parse(list.value).artifacts; expect(artifacts).toHaveLength(1); expect(artifacts[0]?.turnId).toMatch(/^trn_/);
  const read = await core.bridge.call("getArtifact", { params: { id, artifact: artifacts[0]!.id } }); expect(read.ok).toBe(true); if (!read.ok) throw new Error(read.error.message);
  expect(ArtifactContent.parse(read.value).content).toContain("Artifact payload canary");
  expect(JSON.stringify(list.value)).not.toContain("Artifact payload canary"); expect(JSON.stringify(events)).not.toContain("Artifact payload canary"); expect(events).toHaveLength(1);
  expect(core.bodies).toHaveLength(2);
}, 60_000);
