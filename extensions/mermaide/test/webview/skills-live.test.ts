import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ApplySkillUpdateResult, Session, SkillInventory, SkillUpdatePlan, Turn } from "@mermaide/protocol";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
it("reviews a real Core install, keeps manual skill bodies out of the base prompt, and quarantines external changes", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: ["First response"] }, { pieces: ["Second response"] }, { pieces: ["Third response"] }] });
  const inventory = await core.bridge.call("listSkills", {}); if (!inventory.ok) throw new Error(inventory.error.message);
  const apply = async (plan: SkillUpdatePlan) => {
    const result = await core.bridge.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true } });
    if (!result.ok) throw new Error(result.error.message); ApplySkillUpdateResult.parse(result.value);
  };
  const prepare = async (body: unknown) => { const result = await core.bridge.call("prepareSkillUpdate", { body }); if (!result.ok) throw new Error(result.error.message); return SkillUpdatePlan.parse(result.value); };
  if (!SkillInventory.parse(inventory.value).workspaceTrusted) await apply(await prepare({ operation: "review", reviewId: "workspace-trust" }));
  const source = join(core.workspace, "source-review"); mkdirSync(source);
  const original = "---\nname: review\ndescription: Review the requested change against observable behavior and report concrete regressions with evidence.\ndisable-model-invocation: true\n---\nAPPROVED_SKILL_BODY_6482\n";
  writeFileSync(join(source, "SKILL.md"), original);
  const plan = await prepare({ operation: "install", source: { kind: "folder", location: source } });
  expect(plan.afterActivation.mode).toBe("manual"); await apply(plan);
  const terminal = new Set<string>();
  core.bridge.onEvent((event) => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && ["completed", "failed", "interrupted"].includes(data.to ?? "") && data.turnId) terminal.add(data.turnId); });
  const turn = async (prompt: string) => {
    const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } }); if (!created.ok) throw new Error(created.error.message);
    const session = Session.parse(created.value);
    const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt } }); if (!submitted.ok) throw new Error(submitted.error.message);
    const started = Turn.parse(submitted.value); await until(() => terminal.has(started.id), "the skills fixture turn to finish");
    expect(await core.bridge.call("getTurn", { params: { id: started.id } })).toMatchObject({ ok: true, value: { state: "completed" } });
  };
  await turn("Say hello."); expect(JSON.stringify(core.bodies[0])).not.toContain("APPROVED_SKILL_BODY_6482");
  await turn("/skill review"); expect(JSON.stringify(core.bodies[1])).toContain("APPROVED_SKILL_BODY_6482");
  writeFileSync(join(core.workspace, ".mermaide/skills/review/SKILL.md"), original.replace("APPROVED_SKILL_BODY_6482", "UNREVIEWED_EXTERNAL_BODY_9531"));
  await turn("/skill review"); expect(JSON.stringify(core.bodies[2])).not.toContain("UNREVIEWED_EXTERNAL_BODY_9531"); expect(JSON.stringify(core.bodies[2])).not.toContain("APPROVED_SKILL_BODY_6482");
  const changed = await core.bridge.call("listSkills", {}); if (!changed.ok) throw new Error(changed.error.message);
  expect(SkillInventory.parse(changed.value).reviews).toContainEqual(expect.objectContaining({ kind: "skill", status: "quarantined" }));
}, 30_000);

it("loads explicitly reviewed user guidance outside the workspace", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "reviewed-user-skill-"))); cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, ".mermaide/skills/user-guidance"); mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\nname: user-guidance\ndescription: Apply the user's reviewed guidance to the requested change and verify observable behavior with evidence.\ndisable-model-invocation: true\n---\nREVIEWED_USER_GUIDANCE_8712\n");
  const core = await startCore(cleanups, { replies: [{ pieces: ["Guidance applied"] }], env: { HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide") } });
  const inventory = await core.bridge.call("listSkills", {}); if (!inventory.ok) throw new Error(inventory.error.message);
  expect(SkillInventory.parse(inventory.value).skills).toContainEqual(expect.objectContaining({ name: "user-guidance", scope: "user", status: "manual" }));
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } }); if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "/skill user-guidance" } }); if (!submitted.ok) throw new Error(submitted.error.message);
  await until(() => core.bodies.length === 1, "the reviewed user skill to reach the model");
  expect(JSON.stringify(core.bodies[0])).toContain("REVIEWED_USER_GUIDANCE_8712");
}, 30_000);
