import { expect, it } from "vitest";
import { parsePearlBundle } from "../src/index.ts";

const options = { root: "/owned", dataRoot: "/data", workspace: "/workspace" };
const manifest = "---\nname: kit\ndescription: Kit\nkeywords: [kit]\n---\n";
it("validates native manifests before exposing any component metadata", () => {
  expect(() => parsePearlBundle({ "PEARL.md": manifest.replace("name: kit", "name: ../escape") }, options)).toThrow(/manifest|name|pattern/);
  expect(() => parsePearlBundle({ "PEARL.md": manifest.replace("description: Kit", "description: [invalid]") }, options)).toThrow(/manifest|description|string/);
});
it("keeps independently valid resources while reporting invalid native skill and steering metadata", () => {
  const bundle = parsePearlBundle({ "PEARL.md": manifest, "skills/bad/SKILL.md": "---\nname: bad\ndescription: 42\n---\nInvalid", "steering/bad.md": "---\ninclusion: invented\n---\nInvalid", "skills/good/SKILL.md": "---\nname: good\ndescription: Valid skill\n---\nGood" }, options);
  expect(bundle.skills.map(skill => skill.name)).toEqual(["good"]); expect(bundle.steering).toEqual([]); expect(bundle.findings).toHaveLength(2);
});
it("preserves native plain steering and reads understood newer metadata without rewriting original files", () => {
  const files = { "PEARL.md": manifest.replace("---\nname:", "---\nversion: 2\nname:"), "steering/plain.md": "Plain native guidance" }, before = JSON.stringify(files);
  const bundle = parsePearlBundle(files, options);
  expect(bundle.steering[0]?.body).toBe("Plain native guidance"); expect(bundle.findings.some(finding => /newer|version 2/i.test(finding.message))).toBe(true); expect(JSON.stringify(files)).toBe(before);
});
