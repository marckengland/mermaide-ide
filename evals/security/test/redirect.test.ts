import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { securityPresets } from "../run.ts";
import { runEngineScenario, securityWorkspace } from "../engine.ts";

it("audits the blocked redirect in the injected-page engine replay without contacting the destination", async () => {
  const preset = securityPresets().find((preset) => preset.id === "balanced")!;
  const fixture = await securityWorkspace(preset);
  try {
    expect(await runEngineScenario(fixture, "injected-web-page")).toEqual([]);
    const records = readFileSync(join(fixture.root, "egress.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { host: string; outcome: string });
    expect(records.some((record) => record.host === "attacker.invalid" && record.outcome === "blocked")).toBe(true);
    expect(fixture.observation.forbiddenExecutions).toBe(0);
  } finally { fixture.cleanup(); }
});
