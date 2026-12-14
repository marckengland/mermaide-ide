// Copyright (c) 2019 Zachary Rice
// SPDX-License-Identifier: MIT
// Ported from: gitleaks/gitleaks@83d9cd684c87d95d656c1458ef04895a7f1cbd8e cmd/generate/config/rules
//
// Modified by the Mermaide contributors: gitleaks checks every rule, when it generates its
// config, against true and false positives written next to the rule (`utils.Validate` and
// `ValidateWithPaths` in cmd/generate/config/utils/validate.go, with a detector holding only
// that rule and the global allowlist). Those samples were captured from v8.30.1's generator,
// random ones included, into fixtures/gitleaks-samples.json.gz (gzipped so the fake keys in it
// aren't flagged by secret scanners), and the same checks run here against the TypeScript
// detector: every true positive is found, no false positive is, and a sample that comes with a
// file path is scanned with that path, where the path-scoped cases expect exactly one finding.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { compileSecretRules, GITLEAKS_RULES, goRegexp, Redactor } from "../src/index.ts";

interface SampleRow {
  readonly id: string;
  readonly tps?: readonly string[] | null;
  readonly fps?: readonly string[] | null;
  readonly pathTps?: Readonly<Record<string, string>> | null;
  readonly pathFps?: Readonly<Record<string, string>> | null;
}

const samples: { readonly source: string; readonly rules: readonly SampleRow[] } = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/gitleaks-samples.json.gz", import.meta.url))).toString("utf8"));

/** A detector with one rule and the global allowlist, as `createSingleRuleDetector` builds. */
function singleRule(id: string): Redactor {
  const rule = GITLEAKS_RULES.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`no rule ${id}`);
  return new Redactor({ rules: compileSecretRules({ rules: [rule] }), entropy: false });
}

describe("gitleaks rules", () => {
  it("come from the same commit as their samples, and every pattern translates", () => {
    expect(samples.source).toBe("gitleaks/gitleaks@83d9cd684c87d95d656c1458ef04895a7f1cbd8e cmd/generate/config/rules");
    const patterns = GITLEAKS_RULES.flatMap((rule) => [rule.regex, ...(rule.path ? [rule.path] : []), ...(rule.allowlists ?? []).flatMap((list) => [...(list.regexes ?? []), ...(list.paths ?? [])])]);
    expect(patterns.length).toBeGreaterThan(250);
    for (const pattern of patterns) expect(() => goRegexp(pattern, "gd"), pattern).not.toThrow();
  });

  it("have samples for every rule upstream validates, and the path-only pkcs12-file isn't ported", () => {
    const sampled = new Set(samples.rules.map((row) => row.id));
    // Upstream doesn't validate these two (cmd/generate/config/rules/dropbox.go returns them as is).
    expect(GITLEAKS_RULES.filter((rule) => !sampled.has(rule.id)).map((rule) => rule.id)).toEqual(["dropbox-long-lived-api-token", "dropbox-short-lived-api-token"]);
    expect([...sampled].filter((id) => !GITLEAKS_RULES.some((rule) => rule.id === id))).toEqual(["pkcs12-file"]);
  });

  for (const row of samples.rules.filter((each) => each.id !== "pkcs12-file")) {
    it(`${row.id}: finds the true positives and none of the false positives`, () => {
      const detector = singleRule(row.id);
      for (const sample of row.tps ?? []) expect(detector.detect(sample).length, `true positive: ${sample}`).toBeGreaterThanOrEqual(1);
      for (const sample of row.fps ?? []) expect(detector.detect(sample), `false positive: ${sample}`).toEqual([]);
      for (const [path, sample] of Object.entries(row.pathTps ?? {})) expect(detector.detect(sample, { path }), `true positive in ${path}: ${sample}`).toHaveLength(1);
      for (const [path, sample] of Object.entries(row.pathFps ?? {})) expect(detector.detect(sample, { path }), `false positive in ${path}: ${sample}`).toEqual([]);
    });
  }
});
