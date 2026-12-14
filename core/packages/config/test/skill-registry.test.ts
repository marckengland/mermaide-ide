import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function workspace() { const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-registry-"))); roots.push(root); return root; }

it("detects root stacks from admitted manifests and suggests reviewed registry sources without installing", async () => {
  const { detectWorkspaceStack, registrySkillSuggestions } = await import("../src/skill-registry.ts");
  const root = workspace(); writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { react: "1.0.0" }, devDependencies: { typescript: "1.0.0" } }));
  writeFileSync(join(root, "pyproject.toml"), "[project]\nname = 'demo'\n");
  const stack = detectWorkspaceStack(root);
  expect(stack).toEqual(expect.arrayContaining(["typescript", "react", "python"]));
  const suggestions = registrySkillSuggestions(stack);
  expect(suggestions).toHaveLength(3);
  expect(suggestions.every((entry) => entry.source.kind === "registry" && entry.source.location === entry.id && entry.reason.length > 0)).toBe(true);
  expect(registrySkillSuggestions(stack, [suggestions[0]!.name])).toHaveLength(2);
});

it("serves authored registry packs with stable content-addressed revisions and fresh copies", async () => {
  const { loadRegistrySkill } = await import("../src/skill-registry.ts");
  for (const id of ["mermaide-typescript", "mermaide-react", "mermaide-python"]) {
    const loaded = loadRegistrySkill(id);
    expect(loaded.repository).toBe("mermaide:builtin-skills"); expect(loaded.ref).toBe("1.0.0");
    expect(loaded.revision).toMatch(/^[a-f0-9]{64}$/); expect(loaded.sha256).toBe(loaded.revision);
    expect(loaded.files["SKILL.md"]).toContain("paths:");
    loaded.files["SKILL.md"] = "changed by caller";
    expect(loadRegistrySkill(id).files["SKILL.md"]).not.toBe("changed by caller");
    expect(loadRegistrySkill(id).revision).toBe(loaded.revision);
  }
  expect(() => loadRegistrySkill("../../private")).toThrow();
});

it("never follows manifest symlinks or reads a manifest denied by the current admission callback", async () => {
  const { detectWorkspaceStack } = await import("../src/skill-registry.ts");
  const root = workspace(); const outside = workspace(); writeFileSync(join(outside, "package.json"), JSON.stringify({ dependencies: { react: "1.0.0" } }));
  symlinkSync(join(outside, "package.json"), join(root, "package.json"));
  expect(detectWorkspaceStack(root)).not.toContain("react");
  mkdirSync(join(root, "project")); writeFileSync(join(root, "project/package.json"), JSON.stringify({ dependencies: { react: "1.0.0" } }));
  expect(detectWorkspaceStack(join(root, "project"), { readAllowed: () => false })).toEqual([]);
});
