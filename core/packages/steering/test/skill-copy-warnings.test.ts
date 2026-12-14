import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ConfigItem } from "@mermaide/config";
import { SkillEngine } from "../src/skills.ts";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
function setup() {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "skill-copies-"))); directories.push(workspace);
  const items: ConfigItem[] = [];
  const add = (origin: ConfigItem["source"]["connector"], name: string, version: string, body: string, patterns: string[] = []) => {
    const file = path.join(workspace, `.${origin}/skills/${name}/SKILL.md`); mkdirSync(path.dirname(file), { recursive: true });
    const description = "Review matching project files against the selected task while preserving existing interfaces and configured checks.";
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  version: ${version}\n---\n${body}\n`);
    const item: ConfigItem = { kind: "skill", id: `skill:${name}`, scope: "workspace", source: { connector: origin, path: file }, data: { name, description, metadata: { version }, ...(patterns.length ? { paths: patterns } : {}) } };
    items.push(item); return item;
  };
  const runtime = new SkillEngine({ workspace, items: () => items, priority: () => ["kiro", "claude"], approved: () => true, readAccess: () => ({ allowed: true }), availableTools: () => ["read", "skill"], redact: (text) => text });
  return { add, runtime };
}

it("reports stale versions using full-file identities while preserving the configured source winner", () => {
  const h = setup(); h.add("mermaide", "shared", "1.0.0", "Original workflow."); h.add("claude", "shared", "1.1.0", "Updated workflow.");
  const entries = h.runtime.entries();
  expect(entries.find((entry) => !entry.shadowed)?.item.source.connector).toBe("mermaide");
  expect(entries.find((entry) => entry.item.source.connector === "mermaide")?.warnings.join(" ")).toMatch(/stale|newer copy/i);
});

it("reports content differences at the same version even when the bodies match", () => {
  const h = setup(); h.add("kiro", "shared", "1.0.0", "Same body."); const other = h.add("claude", "shared", "1.0.0", "Same body.");
  writeFileSync(other.source.path, "---\nname: shared\ndescription: Changed activation metadata in this otherwise identical skill body.\ndisable-model-invocation: true\n---\nSame body.\n");
  const entries = h.runtime.entries();
  expect(entries.every((entry) => entry.warnings.some((warning) => /copies.*differ|different content|version conflict/i.test(warning)))).toBe(true);
  expect(entries.find((entry) => !entry.shadowed)?.item.source.connector).toBe("kiro");
});

it("flags overlapping file triggers without changing activation or flagging disjoint folders", () => {
  const h = setup(); h.add("mermaide", "first", "1.0.0", "First workflow.", ["src/**"]); h.add("mermaide", "second", "1.0.0", "Second workflow.", ["src/**/*.ts"]); h.add("mermaide", "third", "1.0.0", "Other workflow.", ["tests/**"]);
  const entries = h.runtime.entries();
  for (const name of ["first", "second"]) expect(entries.find((entry) => entry.name === name)?.warnings.join(" ")).toMatch(/overlap/i);
  expect(entries.find((entry) => entry.name === "third")?.warnings.join(" ")).not.toMatch(/overlap/i);
  expect(entries.every((entry) => entry.activation.mode === "fileMatch" && !entry.shadowed && !entry.conflict)).toBe(true);
});
