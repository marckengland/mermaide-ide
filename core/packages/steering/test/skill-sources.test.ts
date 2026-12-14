import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSkillSource } from "../src/skill-sources.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const value = mkdtempSync(path.join(tmpdir(), "skill-source-")); roots.push(value); return value; };
describe("bounded reviewed skill sources", () => {
  it("freezes all owned source bytes and detects content changes", async () => {
    const dir = root(); writeFileSync(path.join(dir, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nBody");
    mkdirSync(path.join(dir, "references")); writeFileSync(path.join(dir, "references", "guide.md"), "Reference");
    const request = { kind: "folder" as const, location: dir };
    const first = await loadSkillSource(request, { readAccess: () => ({ allowed: true }) });
    expect(Object.keys(first.files)).toEqual(["SKILL.md", "references/guide.md"]);
    writeFileSync(path.join(dir, "references", "guide.md"), "Changed");
    expect((await loadSkillSource(request, { readAccess: () => ({ allowed: true }) })).identity).not.toBe(first.identity);
  });
  it("refuses escaped links, excluded files, credentials, and trees without a skill", async () => {
    const dir = root(), outside = root(); writeFileSync(path.join(dir, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nBody");
    writeFileSync(path.join(outside, "secret"), "must not read"); symlinkSync(path.join(outside, "secret"), path.join(dir, "linked"));
    await expect(loadSkillSource({ kind: "folder", location: dir }, { readAccess: () => ({ allowed: true }) })).rejects.toThrow(/link|regular/i);
    rmSync(path.join(dir, "linked")); writeFileSync(path.join(dir, ".env"), "SECRET=value");
    await expect(loadSkillSource({ kind: "folder", location: dir }, { readAccess: () => ({ allowed: true }) })).rejects.toThrow(/credential/i);
    rmSync(path.join(dir, ".env"));
    await expect(loadSkillSource({ kind: "folder", location: dir }, { readAccess: () => ({ allowed: false }) })).rejects.toThrow(/excluded/i);
    await expect(loadSkillSource({ kind: "folder", location: outside }, { readAccess: () => ({ allowed: true }) })).rejects.toThrow(/SKILL/);
  });
  it("pins remote refs and routes every request through the supplied network port", async () => {
    const content = Buffer.from("---\nname: review\ndescription: Review code\n---\nBody");
    const calls: string[] = [], sha = "a".repeat(40), blob = content.toString("base64"), blobSha = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    const network = async (url: string) => {
      calls.push(url);
      return url.includes("/commits/") ? { sha, commit: { tree: { sha: "c".repeat(40) } } } : url.includes("/git/trees/") ? { truncated: false, tree: [{ path: "skills/review/SKILL.md", type: "blob", mode: "100644", sha: blobSha, size: content.length }] } : { encoding: "base64", content: blob };
    };
    const result = await loadSkillSource({ kind: "repository", location: "https://github.com/example/packs", ref: "main", subpath: "skills/review" }, { readAccess: () => ({ allowed: true }), network });
    expect(result.source.revision).toBe(sha); expect(calls).toHaveLength(3); expect(result.files["SKILL.md"]).toContain("Body");
    await expect(loadSkillSource({ kind: "repository", location: "https://user:password@github.com/example/packs" }, { readAccess: () => ({ allowed: true }), network })).rejects.toThrow(/credential|public/i);
  });
});
