import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ConfigItem } from "@mermaide/config";
import { SessionId } from "@mermaide/protocol";
import { AgentRegistry } from "@mermaide/engine";
import { SkillEngine, skillTool } from "../src/skills.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function setup(manual = false) {
  const workspace = mkdtempSync(path.join(tmpdir(), "mermaide-skills-")); directories.push(workspace);
  const file = path.join(workspace, ".mermaide/skills/review/SKILL.md"); mkdirSync(path.dirname(file), { recursive: true });
  const description = "Review TypeScript changes against the requested behavior and report concrete regressions with evidence.";
  writeFileSync(file, `---\nname: review\ndescription: ${description}\n${manual ? "disable-model-invocation: true\n" : ""}---\n\nFULL_BODY_ONLY_ON_ACTIVATION\n`);
  const item: ConfigItem = { kind: "skill", id: "skill:review", scope: "workspace", source: { connector: "mermaide", path: file }, data: { name: "review", description, ...(manual ? { "disable-model-invocation": true } : {}) } };
  let approved = true;
  const engine = new SkillEngine({ workspace, items: () => [item], approved: () => approved, readAccess: () => ({ allowed: true }), availableTools: () => ["read", "skill"], redact: (text) => text });
  const input = { sessionId: SessionId.parse("ses_00000000000000000000000000"), turnId: null, agent: new AgentRegistry().resolve("build"), prompt: "Review the change.", files: [], folders: [], tools: new Set(["read", "skill"]) };
  return { engine, input, item, file, revoke: () => { approved = false; } };
}
it("puts only names/descriptions into the stable index and loads body on demand", async () => {
  const h = setup();
  const sections = h.engine.sections(h.input).sections;
  expect(sections).toContainEqual(expect.objectContaining({ slot: "skill-index", stable: true, text: expect.stringContaining("review") }));
  expect(JSON.stringify(sections)).not.toContain("FULL_BODY_ONLY_ON_ACTIVATION");
  const loaded = await skillTool(h.engine).run({ name: "review" }, { sessionId: h.input.sessionId, turnId: "trn_test" as never, callId: "call", idempotencyKey: "call", agent: "build", model: null, signal: new AbortController().signal });
  expect(loaded.output).toContain("FULL_BODY_ONLY_ON_ACTIVATION");
});
it("keeps a manual-only skill out of the automatic index and requires explicit user invocation", () => {
  const h = setup(true);
  expect(h.engine.sections(h.input).sections).toEqual([]);
  expect(h.engine.load("review", h.input.sessionId)).toMatchObject({ ok: false });
  const activated = h.engine.sections({ ...h.input, prompt: "/skill review" }).sections;
  expect(activated).toContainEqual(expect.objectContaining({ slot: "skill-active", stable: false, text: expect.stringContaining("FULL_BODY_ONLY_ON_ACTIVATION") }));
});
it("quarantines an instruction immediately when current content approval is revoked", () => {
  const h = setup(); h.revoke();
  expect(h.engine.sections(h.input).sections).toEqual([]);
  expect(h.engine.load("review", h.input.sessionId)).toMatchObject({ ok: false });
});
