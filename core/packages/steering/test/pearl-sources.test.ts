import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { setReviewedFixtureMode } from "../../storage/test/support/reviewed-mode.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { loadPearlSource, loadSkillSource } from "../src/skill-sources.ts";

const roots: string[] = [];
const root = () => { const dir = mkdtempSync(path.join(tmpdir(), "pearl-source-")); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const options = { readAccess: () => ({ allowed: true }) };

it.each(["PEARL.md", "plugin.json", ".claude-plugin/plugin.json"])("freezes original %s resources and executable intent without writing or running them", async (manifest) => {
  const dir = root(); mkdirSync(path.dirname(path.join(dir, manifest)), { recursive: true });
  writeFileSync(path.join(dir, manifest), "original manifest");
  writeFileSync(path.join(dir, "server"), Buffer.from([0, 255, 128, 1])); setReviewedFixtureMode(path.join(dir, "server"), 0o751);
  writeFileSync(path.join(dir, "__proto__"), "ordinary resource");
  const before = readdirSync(dir), request = { kind: "folder" as const, location: dir };
  const first = await loadPearlSource(request, options);
  expect(Object.hasOwn(first.files, "__proto__")).toBe(true);
  expect(first.files.server).toEqual(Buffer.from([0, 255, 128, 1]));
  expect(first.modes.server).toBe(0o700); expect(first.modes[manifest]).toBe(0o600);
  expect(readFileSync(path.join(dir, manifest), "utf8")).toBe("original manifest"); expect(readdirSync(dir)).toEqual(before);
  setReviewedFixtureMode(path.join(dir, "server"), 0o600);
  expect((await loadPearlSource(request, options)).identity).not.toBe(first.identity);
  writeFileSync(path.join(dir, "server"), "changed");
  expect((await loadPearlSource(request, options)).source.sha256).not.toBe(first.source.sha256);
});

it("loads a bounded registry tree while preserving bytes, modes and its pinned version", async () => {
  const files = { "plugin.json": '{"name":"registry-kit"}', "bin/run": Buffer.from([0, 1, 2]), ["__proto__"]: "ordinary resource" };
  const registry = () => ({ files, modes: { "bin/run": 0o700 }, repository: "authored", ref: "v1", revision: "a".repeat(40), sha256: "f".repeat(64) });
  const result = await loadPearlSource({ kind: "registry", location: "registry-kit", ref: "v1" }, { ...options, registry });
  expect(result.source.revision).toBe("a".repeat(40)); expect(result.files["bin/run"]).toEqual(files["bin/run"]); expect(result.modes["bin/run"]).toBe(0o700);
  await expect(loadPearlSource({ kind: "registry", location: "registry-kit", ref: "v2" }, { ...options, registry })).rejects.toThrow(/version/);
});

it("authenticates every GitHub blob and executable mode in the selected immutable subtree", async () => {
  const blobs = new Map<string, Buffer>();
  const entry = (name: string, content: Buffer, mode: string) => {
    const sha = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex"); blobs.set(sha, content);
    return { path: `packs/kit/${name}`, type: "blob", mode, sha, size: content.length };
  };
  const tree = [entry(".claude-plugin/plugin.json", Buffer.from('{"name":"kit"}'), "100644"), entry("bin/server", Buffer.from([0, 128, 255]), "100755")];
  const calls: string[] = [];
  let forged = false;
  const network = async (url: string) => {
    calls.push(url);
    if (url.includes("/commits/")) return { sha: "a".repeat(40), commit: { tree: { sha: "b".repeat(40) } } };
    if (url.includes("/git/trees/")) return { truncated: false, tree };
    return { encoding: "base64", content: (forged ? Buffer.from("forged") : blobs.get(url.split("/").at(-1)!)!).toString("base64") };
  };
  const request = { kind: "repository" as const, location: "https://github.com/example/packs", ref: "main", subpath: "packs/kit" };
  const result = await loadPearlSource(request, { ...options, network });
  expect(result.source.revision).toBe("a".repeat(40)); expect(result.source.subpath).toBe("packs/kit"); expect(calls).toHaveLength(4);
  expect(result.modes["bin/server"]).toBe(0o700); expect(result.files["bin/server"]).toEqual(Buffer.from([0, 128, 255]));
  forged = true; await expect(loadPearlSource(request, { ...options, network })).rejects.toThrow(/identity/);
});

it("rejects excluded files, links, credentials, missing manifests and unsafe repository sources", async () => {
  const dir = root(), outside = root(); writeFileSync(path.join(dir, "PEARL.md"), "manifest"); writeFileSync(path.join(outside, "resource"), "outside");
  const request = { kind: "folder" as const, location: dir };
  symlinkSync(path.join(outside, "resource"), path.join(dir, "linked")); await expect(loadPearlSource(request, options)).rejects.toThrow(/link|regular/);
  rmSync(path.join(dir, "linked")); writeFileSync(path.join(dir, ".env"), "untracked canary"); await expect(loadPearlSource(request, options)).rejects.toThrow(/credential/);
  rmSync(path.join(dir, ".env")); await expect(loadPearlSource(request, { readAccess: (file) => ({ allowed: path.basename(file) !== "PEARL.md" }) })).rejects.toThrow(/excluded/);
  await expect(loadPearlSource({ kind: "folder", location: outside }, options)).rejects.toThrow(/manifest|PEARL/);
  let network = 0;
  for (const location of ["https://user:pass@github.com/example/packs", "https://gitlab.com/example/packs"]) await expect(loadPearlSource({ kind: "repository", location }, { ...options, network: async () => { network++; } })).rejects.toThrow(/public|host|github/);
  expect(network).toBe(0);
});

it("keeps existing skill source hashes and text contracts", async () => {
  const dir = root(); writeFileSync(path.join(dir, "SKILL.md"), "skill body"); writeFileSync(path.join(dir, "__proto__"), "ordinary resource");
  const result = await loadSkillSource({ kind: "folder", location: dir }, options);
  const expected = Object.entries({ "SKILL.md": "skill body", ["__proto__"]: "ordinary resource" }).sort(([a], [b]) => a.localeCompare(b));
  expect(result.source.sha256).toBe(createHash("sha256").update(JSON.stringify(expected)).digest("hex")); expect(Object.hasOwn(result.files, "__proto__")).toBe(true);
  expect(typeof result.files["SKILL.md"]).toBe("string"); expect(Object.keys(result).sort()).toEqual(["files", "identity", "source"]);
});
