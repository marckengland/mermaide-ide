import { expect, it } from "vitest";
import { compileConfig, type ConfigItem } from "../src/index.ts";

it("refuses unequal-source skills at the same resolution rank rather than choosing by path", () => {
  const item = (path: string): ConfigItem => ({ kind: "skill", id: "skill:review", scope: "workspace", source: { connector: "claude", path }, data: { name: "review", description: "A review skill" } });
  for (const items of [[item("/repo/.claude/a/SKILL.md"), item("/repo/.claude/b/SKILL.md")], [item("/repo/.claude/b/SKILL.md"), item("/repo/.claude/a/SKILL.md")]]) {
    const result = compileConfig({ priority: ["claude"], sources: [{ scope: "workspace", origin: "claude", items, unmapped: [], permissions: [], problems: [] }] });
    expect(result.effective).toEqual([]);
    expect(result.items).toHaveLength(2);
    expect(result.problems).toContainEqual(expect.objectContaining({ message: expect.stringMatching(/ambiguous|collision|conflict/i) }));
  }
});
