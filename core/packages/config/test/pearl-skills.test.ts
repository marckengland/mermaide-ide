import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConfigService } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
it("discovers pearl skills below direct workspace skills and retains their provenance", async () => {
  const workspace = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-skills-"))); dirs.push(workspace);
  const pearl = path.join(workspace, ".mermaide/pearls/team"), nested = path.join(pearl, "skills/review"), direct = path.join(workspace, ".mermaide/skills/review");
  mkdirSync(nested, { recursive: true }); mkdirSync(direct, { recursive: true });
  writeFileSync(path.join(pearl, "PEARL.md"), "---\nname: team\ndescription: Team guidance\nkeywords: [review]\n---\nTeam rules\n");
  const body = "---\nname: review\ndescription: Review code with evidence\n---\n";
  writeFileSync(path.join(nested, "SKILL.md"), body + "Pearl guidance\n"); writeFileSync(path.join(direct, "SKILL.md"), body + "Project guidance\n");
  const config = new ConfigService({ workspace, home: workspace, userConfigDir: path.join(workspace, "user") });
  const result = await config.compile();
  expect(result.items.filter((item) => item.kind === "skill")).toHaveLength(2);
  expect(result.effective.find((item) => item.kind === "skill")?.source.path).toBe(path.join(direct, "SKILL.md"));
  expect(result.items.find((item) => item.source.path === path.join(nested, "SKILL.md"))?.overriddenBy).toBeDefined();
});
