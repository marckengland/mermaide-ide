import { createHash } from "node:crypto";
import bundled from "../../../../registry/pearls.json" with { type: "json" };

/** Authored, embedded entries. Registry browsing never fetches or starts a plugin. */
export const pearlRegistry = bundled.entries.map(({ id, name, version, description }) => ({ id, name, version, description }));
export function loadRegistryPearl(id: string) {
  const entry = bundled.entries.find(entry => entry.id === id);
  if (!entry) throw new Error("Unknown bundled Pearl registry ID.");
  const files = { ...entry.files };
  const sha256 = createHash("sha256").update(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
  return { files, repository: "mermaide:builtin-pearls", ref: entry.version, revision: sha256, sha256 };
}
