import { describe, expect, it } from "vitest";
import { resolveRole, selectRoleModel } from "../src/routing.ts";

const roles = { default: ["fake/base"], frontend: ["fake/unavailable", "fake/ui"], backend: ["fake/server"], research: ["fake/search"], custom: ["fake/custom"] };
const roleGlobs = { frontend: ["**/*.{tsx,css}", "web/**"], backend: ["**/*.go", "api/**"] };

describe("role resolution", () => {
  it("prefers task metadata, then the agent role, then file majority, then default", () => {
    const context = { roles, roleGlobs, files: ["src/a.tsx", "src/b.css", "api/main.go"] };
    expect(resolveRole({ ...context, taskRole: "custom", agentRole: "research" })).toEqual({ role: "custom", source: "task" });
    expect(resolveRole({ ...context, agentRole: "research" })).toEqual({ role: "research", source: "agent" });
    expect(resolveRole(context)).toEqual({ role: "frontend", source: "files" });
    expect(resolveRole({ roles, roleGlobs, files: ["README.md"] })).toEqual({ role: "default", source: "default" });
  });
  it("counts a candidate file once per role and resolves ties deterministically to default", () => {
    expect(resolveRole({ roles, roleGlobs, files: ["web/a.tsx", "web/a.tsx", "api/main.go"] })).toEqual({ role: "default", source: "default" });
    expect(resolveRole({ roles, roleGlobs, files: ["web\\a.tsx", "web\\b.css"] })).toEqual({ role: "frontend", source: "files" });
  });
  it("skips models without credentials while preserving the configured order", async () => {
    const seen: string[] = [];
    const selected = await selectRoleModel({ roles, roleGlobs, files: ["src/main.tsx"], available: async (id) => { seen.push(id); return id !== "fake/unavailable"; } });
    expect(selected).toMatchObject({ role: "frontend", model: "fake/ui", reason: "role-first" });
    expect(seen).toEqual(["fake/unavailable", "fake/ui"]);
  });
  it("honors an explicit session pin without silently replacing an unavailable pin", async () => {
    const context = { roles, roleGlobs, taskRole: "frontend", available: async (id: string) => id !== "fake/missing" };
    expect(await selectRoleModel({ ...context, pinnedModel: "fake/server" })).toMatchObject({ model: "fake/server", reason: "pinned" });
    await expect(selectRoleModel({ ...context, pinnedModel: "fake/missing" })).rejects.toThrow(/pinned.*unavailable/i);
    await expect(selectRoleModel({ roles, roleGlobs, taskRole: "frontend", available: async () => false })).rejects.toThrow(/usable.*frontend/i);
  });
});
