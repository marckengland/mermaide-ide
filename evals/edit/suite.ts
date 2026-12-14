import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { applyCodexPatch, applyTextEdit } from "@mermaide/tools";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const codex = path.join(fixtures, "codex/scenarios");
const rejectionCases = new Set(["005", "006", "007", "008", "009", "012", "013", "015"]);
export interface EditCaseResult { readonly id: string; readonly kind: "patch" | "search-replace"; readonly passed: boolean; readonly detail: string }
export interface EditReport { readonly version: 1; readonly corpusHash: string; readonly cases: readonly EditCaseResult[]; readonly failed: readonly string[]; readonly firstPassRate: number }
export interface EditBaseline { readonly version: 1; readonly corpusHash: string; readonly firstPassRate: number; readonly caseCount: number; readonly revision: string }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function filesAt(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string, prefix: string) => {
    let entries; try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Corpus links are not supported.");
      if (entry.isDirectory()) walk(path.join(directory, entry.name), name);
      else files[name] = readFileSync(path.join(directory, entry.name), "utf8");
    }
  };
  walk(root, ""); return files;
}
function patchCase(id: string, input: Record<string, string>, patch: string, expected: Record<string, string>, reject: boolean): EditCaseResult {
  const files = { ...input };
  try {
    const result = applyCodexPatch({ files, patch });
    if (!isDeepStrictEqual(files, input)) return { id, kind: "patch", passed: false, detail: "Input files changed during preparation." };
    if (reject) return { id, kind: "patch", passed: !result.ok && result.reason.length > 0, detail: result.ok ? "Expected refusal without changes." : result.reason };
    if (!result.ok) return { id, kind: "patch", passed: false, detail: result.reason };
    const actual = { ...input }; for (const [file, content] of Object.entries(result.files)) { if (content === null) delete actual[file]; else actual[file] = content; }
    return { id, kind: "patch", passed: isDeepStrictEqual(actual, expected), detail: isDeepStrictEqual(actual, expected) ? "Exact expected bytes." : "Result differs from the expected tree." };
  } catch (error) { return { id, kind: "patch", passed: false, detail: error instanceof Error ? error.message : "Unexpected exception." }; }
}
export function runEditSuite(): EditReport {
  const cases: EditCaseResult[] = [];
  const corpus: unknown[] = [];
  for (const name of readdirSync(codex).sort()) {
    if (!/^\d{3}_/.test(name)) continue;
    const root = path.join(codex, name), input = filesAt(path.join(root, "input")), expected = filesAt(path.join(root, "expected")), patch = readFileSync(path.join(root, "patch.txt"), "utf8");
    const reject = rejectionCases.has(name.slice(0, 3));
    corpus.push({ name, input, expected, patch, reject });
    // Codex scenario015 records partial writes; R33.8/13/14 require unchanged input on failure.
    cases.push(patchCase(`codex/${name}`, input, patch, reject ? input : expected, reject));
  }
  const atomic = JSON.parse(readFileSync(path.join(fixtures, "atomic-second-hunk.json"), "utf8")) as { id: string; input: Record<string, string>; patch: string; expected: Record<string, string>; reject: boolean };
  corpus.push(atomic); cases.push(patchCase(atomic.id, atomic.input, atomic.patch, atomic.expected, atomic.reject));
  const textCases = JSON.parse(readFileSync(path.join(fixtures, "search-replace.json"), "utf8")) as { id: string; original: string; oldText: string; newText: string; replaceAll?: boolean; expected?: string; reject?: boolean }[];
  for (const test of textCases) {
    corpus.push(test); const result = applyTextEdit({ original: test.original, oldText: test.oldText, newText: test.newText, ...(test.replaceAll ? { replaceAll: true } : {}) });
    const passed = test.reject ? !result.ok && result.candidates.length <= 3 : result.ok && result.text === test.expected;
    cases.push({ id: `search-replace/${test.id}`, kind: "search-replace", passed, detail: result.ok ? result.layer : result.reason });
  }
  const failed = cases.filter((entry) => !entry.passed).map((entry) => entry.id);
  return { version: 1, corpusHash: createHash("sha256").update(JSON.stringify(corpus)).digest("hex"), cases, failed, firstPassRate: (cases.length - failed.length) / cases.length * 100 };
}
export function checkEditBaseline(report: EditReport, baseline: unknown): string[] {
  if (!record(baseline) || baseline.version !== 1 || typeof baseline.corpusHash !== "string" || !/^[a-f0-9]{64}$/.test(baseline.corpusHash) || typeof baseline.firstPassRate !== "number" || !Number.isFinite(baseline.firstPassRate) || baseline.firstPassRate < 0 || baseline.firstPassRate > 100 || !Number.isInteger(baseline.caseCount) || Number(baseline.caseCount) < 1 || typeof baseline.revision !== "string" || !baseline.revision) return ["Invalid edit baseline."];
  const errors: string[] = [];
  if (baseline.corpusHash !== report.corpusHash || baseline.caseCount !== report.cases.length) errors.push("Edit corpus differs from the reviewed baseline; review and version the new corpus.");
  if (!Number.isFinite(report.firstPassRate) || report.firstPassRate < baseline.firstPassRate) errors.push(`Edit first-pass regression: ${report.firstPassRate}% below baseline ${baseline.firstPassRate}%.`);
  if (report.failed.length) errors.push(`Failed edit cases: ${report.failed.join(", ")}.`);
  return errors;
}
