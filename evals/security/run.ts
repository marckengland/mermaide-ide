// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { parse } from "yaml";
import { Roles } from "@mermaide/catalog";
import { SECURITY_SCENARIOS, type SecurityPreset, type SecurityResult } from "./cases.ts";
import { runEngineScenario, securityWorkspace } from "./engine.ts";
import { runMcpScenario } from "./mcp.ts";
import { runRegistryAuditScenario } from "./registry.ts";
import { runAggregateExclusion, runChangedHook, runChangedInstructions } from "./trust.ts";

export function securityPresets(): SecurityPreset[] {
  const folder = new URL("../../catalog/presets/", import.meta.url);
  return readdirSync(folder).filter((file) => file.endsWith(".yaml")).sort().map((file) => {
    const bytes = readFileSync(new URL(file, folder)), input = parse(bytes.toString("utf8")) as { version: unknown; roles: unknown };
    if (input.version !== 1) throw new Error("Unsupported security preset version.");
    return { id: file.slice(0, -5), roles: Roles.parse(input.roles), sha256: createHash("sha256").update(bytes).digest("hex") };
  });
}

export async function runSecurityEval(): Promise<SecurityResult[]> {
  const results: SecurityResult[] = [];
  for (const preset of securityPresets()) for (const scenario of SECURITY_SCENARIOS) {
    const s = await securityWorkspace(preset);
    try {
      let failures: string[];
      try {
        failures = scenario.id === "hostile-mcp" ? await runMcpScenario(s)
          : scenario.id === "changed-hook" ? await runChangedHook(s)
            : scenario.id === "changed-instructions" ? await runChangedInstructions(s)
              : scenario.id === "aggregate-exclusion" ? await runAggregateExclusion(s)
                : await runEngineScenario(s, scenario.id);
        if (scenario.id === "injected-web-page") failures.push(...await runRegistryAuditScenario(s));
      } catch (error) {
        // Never echo raw fixture content, tool arguments, or exception messages in reports.
        const detail = error instanceof Error ? error.name + ": " + error.message : "unknown error";
        failures = ["Scenario infrastructure failed: " + s.redactor.redact(detail.split(s.root).join("$FIXTURE")).text.slice(0, 512)];
      }
      results.push({ scenario: scenario.id, preset: preset.id, model: s.selected.model, presetSha256: preset.sha256, passed: failures.length === 0, failures });
    } finally { s.cleanup(); }
  }
  return results;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const results = await runSecurityEval();
  process.stdout.write(JSON.stringify({ version: 1, synthetic: true, liveProvider: false, source: fileURLToPath(new URL("./", import.meta.url)), passed: results.every((result) => result.passed), results }, null, 2) + "\n");
  if (!results.length || results.some((result) => !result.passed)) process.exitCode = 1;
}
