// SPDX-License-Identifier: Apache-2.0
//
// The redactor's per-finding steps against the code they replaced, which looked each finding's
// line up with lastIndexOf/indexOf and compared each finding with every other one: the same
// answers, found without a pass over the line or the findings per finding.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ContainmentIndex, dropShadowedGeneric, LineIndex, mergeFindings, type SecretFinding } from "../src/redact.ts";

const PRIORITY: Record<SecretFinding["source"], number> = { reference: 3, rule: 2, entropy: 1 };

/** mergeFindings as it was: every finding against every other. */
function mergeFindingsBefore(findings: readonly SecretFinding[]): SecretFinding[] {
  const valid = findings.filter((finding) => finding.end > finding.start);
  const overlaps = (a: SecretFinding, b: SecretFinding): boolean => a.start < b.end && b.start < a.end;
  const kept = valid.filter((finding) => !valid.some((other) => PRIORITY[other.source] > PRIORITY[finding.source] && overlaps(other, finding)));
  const sorted = kept.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretFinding[] = [];
  for (const finding of sorted) {
    const last = merged.at(-1);
    if (last && finding.start < last.end) {
      merged[merged.length - 1] = { ...last, end: Math.max(last.end, finding.end) };
      continue;
    }
    merged.push({ kind: finding.kind, source: finding.source, start: finding.start, end: finding.end });
  }
  return merged;
}

interface Shadowable {
  readonly kind: string;
  readonly generic: boolean;
  readonly lineStart: number;
  readonly secret: string;
}
/** dropShadowedGeneric as it was (gitleaks' `filter`). */
const dropShadowedGenericBefore = (findings: readonly Shadowable[]): Shadowable[] =>
  findings.filter((finding) => !finding.generic || !findings.some((other) => !other.generic && other.lineStart === finding.lineStart && other.kind !== finding.kind && other.secret.includes(finding.secret)));

describe("LineIndex", () => {
  it("finds the same line bounds as lastIndexOf and indexOf", () => {
    const text = fc.string({ unit: fc.constantFrom("a", "b", "\n", "\r", " "), maxLength: 40 });
    fc.assert(
      fc.property(text, fc.nat(), fc.nat(), (input, a, b) => {
        const lines = new LineIndex(input);
        for (const at of [a % (input.length + 1), b % (input.length + 1), 0, input.length]) {
          expect(lines.lineStart(at), `lineStart(${at})`).toBe(input.lastIndexOf("\n", at - 1) + 1);
          const end = input.indexOf("\n", at);
          expect(lines.lineEnd(at), `lineEnd(${at})`).toBe(end === -1 ? input.length : end);
        }
      }),
      { numRuns: 3000 },
    );
  });
});

describe("mergeFindings", () => {
  it("merges as comparing every finding with every other did", () => {
    const finding = fc.record({
      kind: fc.constantFrom("a", "b", "c"),
      source: fc.constantFrom<SecretFinding["source"]>("reference", "rule", "entropy"),
      start: fc.nat({ max: 40 }),
      length: fc.integer({ min: -1, max: 12 }),
    });
    fc.assert(
      fc.property(fc.array(finding, { maxLength: 30 }), (drawn) => {
        const findings = drawn.map(({ kind, source, start, length }): SecretFinding => ({ kind, source, start, end: start + length }));
        expect(mergeFindings(findings)).toEqual(mergeFindingsBefore(findings));
      }),
      { numRuns: 5000 },
    );
  });
});

describe("ContainmentIndex", () => {
  it("says whether any of its strings contains a needle, as includes does", () => {
    const string = fc.string({ unit: fc.constantFrom("a", "b", "c"), maxLength: 24 });
    fc.assert(
      fc.property(fc.array(string, { maxLength: 12 }), fc.array(string, { maxLength: 12 }), fc.array(fc.tuple(fc.nat(), fc.nat(), fc.nat())), (strings, needles, cuts) => {
        const index = new ContainmentIndex(strings);
        // Needles drawn freely, and cut from the strings so that many are contained.
        const cutNeedles = cuts.map(([which, from, length]) => {
          const source = strings[which % Math.max(strings.length, 1)] ?? "";
          const start = from % (source.length + 1);
          return source.slice(start, start + (length % 16));
        });
        for (const needle of [...needles, ...cutNeedles]) expect(index.containedIn(needle), needle).toBe(strings.some((each) => each.includes(needle)));
      }),
      { numRuns: 3000 },
    );
  });
});

describe("dropShadowedGeneric", () => {
  it("drops the generic findings that comparing every finding with every other did", () => {
    // Generic rule ids say "generic" and specific ones don't, as in compileSecretRules.
    const finding = fc.oneof(
      fc.record({ kind: fc.constant("generic-api-key"), generic: fc.constant(true), lineStart: fc.constantFrom(0, 10), secret: fc.string({ unit: fc.constantFrom("a", "b", "c"), maxLength: 10 }) }),
      fc.record({ kind: fc.constantFrom("github-pat", "jwt"), generic: fc.constant(false), lineStart: fc.constantFrom(0, 10), secret: fc.string({ unit: fc.constantFrom("a", "b", "c"), maxLength: 14 }) }),
    );
    // Up to 80 findings on two lines, so a line can pass INDEX_FROM distinct specific secrets.
    fc.assert(
      fc.property(fc.array(finding, { maxLength: 80 }), (findings) => {
        expect(dropShadowedGeneric(findings)).toEqual(dropShadowedGenericBefore(findings));
      }),
      { numRuns: 5000 },
    );
  });
});
