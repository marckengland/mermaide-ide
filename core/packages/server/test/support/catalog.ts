// Test support: a CatalogService over a small bundled layer, with an Egress that writes its
// audit log to a temp dir. The feed is disabled, so nothing leaves the machine.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogService, type Preset } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";

export const TEST_PRESETS: Preset[] = [
  { id: "balanced", label: "Balanced", summary: "Big for backend, fast by default.", roles: { default: ["acme/fast"], backend: ["acme/big", "acme/fast"] } },
  { id: "budget", label: "Budget", summary: "Fast everywhere.", roles: { default: ["acme/fast"] } },
];

export function testCatalog(
  layer: unknown = {
    version: 1,
    providers: { acme: { name: "Acme", sdk: "openai-compatible", env: ["ACME_API_KEY"] }, local: { name: "Local", sdk: "lmstudio", local: true } },
    models: {
      "acme/fast": { displayName: "Acme Fast", contextWindow: 128000, price: { input: 1, output: 4, cacheRead: 0.1 }, capabilities: { tools: true, vision: false } },
      "acme/big": { price: { input: 2, output: 8 }, cliffs: [{ aboveInputTokens: 200000, scope: "request", input: 4, output: 16 }], schedule: [{ tz: "UTC", from: "00:00", to: "06:00", multiplier: 0.5 }] },
    },
  },
  presets: readonly Preset[] = TEST_PRESETS,
): { service: CatalogService; egress: Egress; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-catalog-"));
  const bundledPath = join(dir, "catalog.json");
  writeFileSync(bundledPath, JSON.stringify(layer));
  const presetsPath = join(dir, "presets.json");
  writeFileSync(presetsPath, JSON.stringify({ version: 1, presets }));
  const egress = new Egress({ auditLog: join(dir, "audit", "egress.jsonl") });
  const service = new CatalogService({ bundledPath, presetsPath, userPath: join(dir, "models.yaml"), feed: { url: "", trustedKeys: [], cacheDir: join(dir, "feed") }, egress });
  return { service, egress, dir };
}
