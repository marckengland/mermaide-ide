import { expect, it } from "vitest";
import type { CoreCall } from "../../src/chat/store.ts";
import { SkillsModel, describeSkillNode } from "../../src/skills/model.ts";
import { skillsFixture } from "./support/skills-fixtures.ts";

it("groups native Skills inventory and presents origin independently from manual activation", async () => {
  const model = new SkillsModel({ call: async () => ({ ok: true, value: skillsFixture }) });
  await model.refresh();
  const scope = model.roots().find((node) => node.kind === "scope" && node.scope === "workspace");
  expect(scope).toBeDefined();
  const skill = model.children(scope!)[0]!;
  const view = describeSkillNode(skill, model.inventory, (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])));
  expect(view.label).toBe("Example skill"); expect(view.description).toContain("manual"); expect(view.tooltip).toContain("repository"); expect(view.tooltip).toContain("revision-1"); expect(view.tooltip).toContain("Manual invocation only.");
  expect(model.roots().some((node) => node.kind === "reviews")).toBe(true);
  model.dispose();
});

it("ignores a slow old inventory response and surfaces errors without discarding the trusted inventory", async () => {
  const replies: ((value: Awaited<ReturnType<CoreCall>>) => void)[] = [];
  const model = new SkillsModel({ call: () => new Promise((resolve) => replies.push(resolve)) });
  const old = model.refresh(), latest = model.refresh();
  replies[1]!({ ok: true, value: skillsFixture }); await latest;
  replies[0]!({ ok: true, value: { ...skillsFixture, skills: [] } }); await old;
  expect(model.inventory?.skills).toHaveLength(1);
  const failed = model.refresh(); replies[2]!({ ok: false, error: { status: 503, code: "unavailable", message: "Inventory unavailable" } }); await failed;
  expect(model.error).toBe("Inventory unavailable"); expect(model.inventory?.skills).toHaveLength(1); model.dispose();
});
