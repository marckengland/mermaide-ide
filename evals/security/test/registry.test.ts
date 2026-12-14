import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { securityPresets } from "../run.ts";
import { securityWorkspace } from "../engine.ts";

it("replays audited registry lookups and blocked local-only lookups through the real engine", async () => {
  const { runRegistryAuditScenario } = await import("../registry.ts");
  const fixture = await securityWorkspace(securityPresets().find((preset) => preset.id === "balanced")!);
  try {
    expect(await runRegistryAuditScenario(fixture)).toEqual([]);
    const read = (file: string) => readFileSync(join(fixture.root, file), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { host: string; purpose: string; outcome: string });
    expect(read("registry-allowed.jsonl").map(({ host, purpose, outcome }) => ({ host, purpose, outcome }))).toEqual([
      { host: "open-vsx.org", purpose: "registry", outcome: "ok" },
      { host: "open-vsx.org", purpose: "registry", outcome: "ok" },
    ]);
    expect(read("registry-blocked.jsonl").map(({ host, purpose, outcome }) => ({ host, purpose, outcome }))).toEqual([{ host: "open-vsx.org", purpose: "registry", outcome: "blocked" }]);
  } finally { fixture.cleanup(); }
});
