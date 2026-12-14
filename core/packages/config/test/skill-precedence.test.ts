import { expect, it } from "vitest";
import { compileConfig, type SourceLoad } from "../src/compile.ts";
import type { ConfigItem } from "../src/model.ts";

function source(items: readonly ConfigItem[], origin: SourceLoad["origin"] = "claude"): SourceLoad { return { scope: "workspace", origin, items, problems: [], unmapped: [], permissions: [] }; }
function skill(path: string, connector: ConfigItem["source"]["connector"] = "claude"): ConfigItem { return { kind: "skill", id: "skill:shared", scope: "workspace", source: { connector, path }, data: { name: "shared", description: "Shared skill", inclusion: "manual" } }; }

it("refuses equal-rank skill collisions independently of directory order while exposing both sources", () => {
  const first = skill("/workspace/.claude/skills/one/SKILL.md");
  const second = skill("/workspace/.claude/skills/two/SKILL.md");
  for (const items of [[first, second], [second, first]]) {
    const result = compileConfig({ priority: ["claude"], sources: [source(items)] });
    expect(result.effective).toEqual([]); expect(result.items).toHaveLength(2);
    expect(result.problems.some((problem) => /ambiguous|collision/i.test(problem.message))).toBe(true);
  }
});

it("keeps the Mermaide override authoritative and exposes connector copies as shadowed", () => {
  const own = skill("/workspace/.mermaide/skills/shared/SKILL.md", "mermaide");
  const imported = skill("/workspace/.claude/skills/shared/SKILL.md");
  const result = compileConfig({ priority: ["claude"], sources: [source([imported]), source([own], "mermaide")] });
  expect(result.effective).toEqual([own]);
  expect(result.items.find((item) => item.source.connector === "claude")?.overriddenBy).toBe(`mermaide:${own.source.path}`);
});
