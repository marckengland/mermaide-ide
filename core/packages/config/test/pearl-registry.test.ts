import { expect, it } from "vitest";
import { loadRegistryPearl, pearlRegistry } from "../src/index.ts";
import { loadPearlSource } from "../../steering/src/skill-sources.ts";
import { parsePearlBundle } from "../src/pearl-bundle.ts";

it("loads authored bundled registry trees through the same bounded source and parser contract", async () => {
  expect(pearlRegistry.length).toBeGreaterThan(0);
  for (const entry of pearlRegistry) {
    const source = await loadPearlSource({ kind: "registry", location: entry.id, ref: entry.version }, { readAccess: () => ({ allowed: true }), registry: loadRegistryPearl });
    const bundle = parsePearlBundle(source.files, { root: "/owned/pearls/kit", dataRoot: "/owned/data/kit", workspace: "/owned" });
    expect(bundle.name).toBe(entry.name); expect(bundle.version).toBe(entry.version); expect(bundle.servers).toEqual([]); expect(bundle.hooks).toEqual([]);
    expect(bundle.skills.length + bundle.steering.length).toBeGreaterThan(0);
  }
  expect(() => loadRegistryPearl("unknown")).toThrow(/Unknown/);
});
