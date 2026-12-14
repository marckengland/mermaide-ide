#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Checks every gitleaks rule for time superlinear in the input on inputs built to provoke it:
// `node core/packages/policy/test/audit-rule-scaling.ts [--json] [rule-id…]` (Node 24 runs the
// TypeScript directly). Not part of `check`: it takes about three minutes on an M5 Pro, and far
// longer while something is quadratic. For each rule it builds, from
// the rule's own true-positive samples and keywords, one-line inputs that repeat an anchor whose
// match then fails (every prefix cut of a sample), that repeat whole matches, and that repeat
// keywords, then times a redactor holding only that rule (and no entropy check) at 128 KiB and
// at 1 MiB. Linear is 8×, quadratic 64×. A rule is flagged when the 1 MiB input takes over
// FLAG_MS and more than FLAG_RATIO times the 128 KiB one, or when the 128 KiB input alone takes
// over GUARD_MS (then the 1 MiB input isn't run: a quadratic rule would take minutes).
// Exits 1 when a rule is flagged.
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { compileSecretRules, GITLEAKS_GLOBAL_ALLOWLIST, GITLEAKS_RULES, Redactor } from "../src/index.ts";

const SMALL = 128 * 1024;
const LARGE = 1024 * 1024;
const FLAG_MS = 100;
const FLAG_RATIO = 16;
const GUARD_MS = 250;

interface SampleRow {
  readonly id: string;
  readonly tps?: readonly string[];
}
const samples: { readonly rules: readonly SampleRow[] } = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/gitleaks-samples.json.gz", import.meta.url))).toString("utf8"));
const tpsById = new Map(samples.rules.map((row) => [row.id, row.tps ?? []]));

const cpuMs = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};
/** The faster of two runs, in CPU milliseconds. */
const time = (run: () => unknown): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 2; i++) {
    const at = cpuMs();
    run();
    best = Math.min(best, cpuMs() - at);
    if (best > GUARD_MS) break;
  }
  return best;
};
const repeated = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** Inputs for one rule, by a short name: a generator from size to text. */
function adversarialInputs(tps: readonly string[], keywords: readonly string[]): Map<string, (size: number) => string> {
  const inputs = new Map<string, (size: number) => string>();
  // One-line samples, shortest first, at most three.
  const picked = [...new Set(tps.map((tp) => tp.replace(/[\r\n\u2028\u2029]+/g, " ")))].sort((a, b) => a.length - b.length).slice(0, 3);
  picked.forEach((tp, index) => {
    // An anchor whose rest fails: every prefix cut, repeated on one line.
    const cuts = new Set([1, 2, 3, 4].map((quarter) => Math.max(1, Math.floor((tp.length * quarter) / 5))).concat([tp.length - 1]).filter((cut) => cut > 0 && cut < tp.length));
    for (const cut of cuts) {
      const unit = tp.slice(0, cut);
      inputs.set(`sample ${index} cut ${cut}/${tp.length}, spaced`, (size) => repeated(`${unit} `, size));
      inputs.set(`sample ${index} cut ${cut}/${tp.length}, glued`, (size) => repeated(unit, size));
    }
    // Whole matches: many findings on one line, and one per line.
    inputs.set(`sample ${index} whole, spaced`, (size) => repeated(`${tp} `, size));
    inputs.set(`sample ${index} whole, per line`, (size) => repeated(`${tp}\n`, size));
  });
  for (const keyword of keywords.slice(0, 4)) {
    inputs.set(`keyword ${keyword}, spaced`, (size) => repeated(`${keyword} `, size));
    inputs.set(`keyword ${keyword}, glued`, (size) => repeated(keyword, size));
    inputs.set(`keyword ${keyword}, assigned`, (size) => repeated(`${keyword}=`, size));
    inputs.set(`keyword ${keyword}, identifier run`, (size) => `${keyword}${repeated("a1_", size - keyword.length)}`);
  }
  return inputs;
}

interface Result {
  readonly id: string;
  readonly inputs: number;
  /** The input whose 1 MiB time was largest, with its times. */
  readonly worst: { readonly input: string; readonly smallMs: number; readonly largeMs: number | undefined };
  readonly flagged: readonly string[];
}

const args = process.argv.slice(2);
const json = args.includes("--json");
const only = new Set(args.filter((arg) => !arg.startsWith("--")));
const results: Result[] = [];
const started = Date.now();
for (const rule of GITLEAKS_RULES) {
  if (only.size > 0 && !only.has(rule.id)) continue;
  const redactor = new Redactor({ rules: compileSecretRules({ rules: [rule], global: GITLEAKS_GLOBAL_ALLOWLIST }), entropy: false });
  const inputs = adversarialInputs(tpsById.get(rule.id) ?? [], rule.keywords);
  let worst: Result["worst"] = { input: "", smallMs: 0, largeMs: 0 };
  const flagged: string[] = [];
  for (const [name, make] of inputs) {
    const small = make(SMALL);
    const smallMs = time(() => redactor.redact(small));
    let largeMs: number | undefined;
    if (smallMs > GUARD_MS) flagged.push(`${name}: 128 KiB took ${smallMs.toFixed(0)} ms`);
    else {
      const large = make(LARGE);
      largeMs = time(() => redactor.redact(large));
      if (largeMs > FLAG_MS && largeMs > FLAG_RATIO * smallMs) flagged.push(`${name}: ${largeMs.toFixed(0)} ms at 1 MiB, ${(largeMs / smallMs).toFixed(1)}× 128 KiB`);
    }
    const slowness = (ms: number | undefined): number => ms ?? Number.POSITIVE_INFINITY;
    if (worst.input === "" || slowness(largeMs) > slowness(worst.largeMs)) worst = { input: name, smallMs, largeMs };
  }
  results.push({ id: rule.id, inputs: inputs.size, worst, flagged });
  if (!json) {
    const { input, smallMs, largeMs } = worst;
    const times = largeMs === undefined ? `${smallMs.toFixed(1)} ms at 128 KiB` : `${largeMs.toFixed(1)} ms at 1 MiB (${(largeMs / Math.max(smallMs, 0.01)).toFixed(1)}×)`;
    console.log(`${flagged.length > 0 ? "FLAG" : "ok  "} ${rule.id} (${inputs.size} inputs; slowest: ${input}, ${times})${flagged.map((line) => `\n       ${line}`).join("")}`);
  }
}
const flaggedRules = results.filter((result) => result.flagged.length > 0);
if (json) console.log(JSON.stringify({ rules: results }, null, 1));
else console.log(`\n${results.length} rules, ${results.reduce((sum, result) => sum + result.inputs, 0)} inputs, ${((Date.now() - started) / 1000).toFixed(0)} s: ${flaggedRules.length} flagged${flaggedRules.map((result) => `\n  ${result.id}`).join("")}`);
process.exitCode = flaggedRules.length > 0 ? 1 : 0;
