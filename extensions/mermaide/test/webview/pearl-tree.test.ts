import { expect, it } from "vitest";
import { SkillsModel, describeSkillNode } from "../../src/skills/model.ts";
import { pearlInventoryFixture } from "./support/pearl-fixtures.ts";

it("lists Pearl bundles separately from their nested skills and exposes reviewed provenance", async () => {
  const model = new SkillsModel({ call: async () => ({ ok: true, value: pearlInventoryFixture }) });
  try {
    await model.refresh(); const group = model.roots().find(node => node.kind === "pearls"); expect(group).toBeDefined();
    const child = model.children(group!)[0]!;
    const view = describeSkillNode(child, model.inventory, (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])));
    expect(view.label).toBe("kit"); expect(view.description).toContain("manual"); expect(view.tooltip).toContain("claude"); expect(view.tooltip).toContain("revision-1");
  } finally { model.dispose(); }
});
