import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { mergeRoleSettings, readPresets, RoleSettings, Roles } from "../src/roles.ts";

describe("role settings", () => {
  it("overlays workspace roles and globs individually without dropping unrelated user roles or limits", () => {
    const settings = mergeRoleSettings(
      { roles: { default: ["fake/base"], frontend: ["fake/ui", "fake/backup"], custom: ["fake/custom"] }, roleGlobs: { frontend: ["**/*.tsx"], backend: ["api/**"] }, routing: { maxFilesBeforeEscalate: 8 } },
      { roles: { frontend: ["local/ui"] }, roleGlobs: { frontend: ["web/**"] }, routing: { escalateAfterFailures: 3 } },
    );
    expect(settings.roles).toEqual({ default: ["fake/base"], frontend: ["local/ui"], custom: ["fake/custom"] });
    expect(settings.roleGlobs).toEqual({ frontend: ["web/**"], backend: ["api/**"] });
    expect(settings.routing).toEqual({ auto: false, escalateAfterFailures: 3, maxFilesBeforeEscalate: 8, cacheAware: true });
  });
  it("uses the documented thresholds and rejects invalid routing metadata", () => {
    expect(mergeRoleSettings().routing).toMatchObject({ auto: false, escalateAfterFailures: 2, maxFilesBeforeEscalate: 5 });
    expect(RoleSettings.safeParse({ routing: { escalateAfterFailures: 0 } }).success).toBe(false);
    expect(RoleSettings.safeParse({ roleGlobs: { frontend: [42] } }).success).toBe(false);
  });
  it("ships all four validated starting-point presets with every P0 role", () => {
    const roles = ["default", "spec", "frontend", "backend", "review", "research", "summarize", "cheap", "escalation"];
    const presets = readPresets(fileURLToPath(new URL("../../../../catalog/dist/presets.json", import.meta.url)));
    expect(presets.map((preset) => preset.id).sort()).toEqual(["balanced", "budget", "frontier", "local-only"]);
    for (const id of ["balanced", "budget", "local-only", "frontier"]) {
      const file = fileURLToPath(new URL(`../../../../catalog/presets/${id}.yaml`, import.meta.url));
      const source = readFileSync(file, "utf8"), sourceRoles = Roles.parse(parse(source).roles);
      const preset = presets.find((entry) => entry.id === id)!;
      expect(preset.id).toBe(id);
      expect(preset.roles).toEqual(sourceRoles);
      expect(Object.keys(preset.roles).sort()).toEqual([...roles].sort());
      expect(source.toLowerCase()).toContain("starting point");
    }
  });
});
