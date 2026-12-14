import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CommitMessageResult, ProcessList, Session, Turn } from "@mermaide/protocol";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
it("generates the staged commit message with the cheap role through the real Core", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: ["Update the counter"] }], files: { "a.ts": "export const count = 1;\n" }, models: (api) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }\nmodels:\n  fake/work: {}\n  fake/cheap: {}\nroles:\n  default: [fake/work]\n  cheap: [fake/cheap]\n` });
  execFileSync("git", ["init", "--quiet", core.workspace]); execFileSync("git", ["-C", core.workspace, "add", "a.ts"]);
  const result = await core.bridge.call("generateCommitMessage", { body: { repository: core.workspace } });
  if (!result.ok) throw new Error(result.error.message);
  expect(CommitMessageResult.parse(result.value)).toMatchObject({ message: "Update the counter", model: "fake/cheap" });
  expect(core.bodies).toHaveLength(1); expect(core.bodies[0]).toMatchObject({ model: "cheap" });
  expect(JSON.stringify(core.bodies[0])).toContain("export const count = 1");
  expect(readFileSync(join(core.workspace, "a.ts"), "utf8")).toBe("export const count = 1;\n");
});

it("keeps processes across turn completion and stops them when their session is explicitly ended", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: [], toolCalls: [{ id: "start", name: "process_start", args: { command: `"${process.execPath}" -e "process.stdout.write('listener ready');setInterval(()=>{},1000)"` } }] }, { pieces: ["Started"] }], files: { ".mermaide/permissions.yaml": "version: 1\nrules:\n  - {kind: shell, pattern: '*', decision: allow}\n" } });
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } }); if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Start the fixture process." } }); if (!submitted.ok) throw new Error(submitted.error.message);
  const turn = Turn.parse(submitted.value); let completed = false;
  core.bridge.onEvent((event) => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && data.turnId === turn.id && data.to === "completed") completed = true; });
  await until(() => completed, "the process-start turn to finish");
  const listed = await core.bridge.call("listProcesses", {}); if (!listed.ok) throw new Error(listed.error.message);
  const processes = ProcessList.parse(listed.value); expect(processes.processes).toContainEqual(expect.objectContaining({ sessionId: session.id, state: "running" }));
  const ended = await core.bridge.call("endSession", { params: { id: session.id } }); expect(ended).toMatchObject({ ok: true, value: { sessionId: session.id } });
  const after = await core.bridge.call("listProcesses", {}); if (!after.ok) throw new Error(after.error.message);
  expect(ProcessList.parse(after.value).processes).toContainEqual(expect.objectContaining({ sessionId: session.id, state: "stopped" }));
}, 30_000);
