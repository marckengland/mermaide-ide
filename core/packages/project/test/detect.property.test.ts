// Task 5.4 property tests: for any mix of ecosystems in one repo, detection is deterministic,
// each ecosystem's candidates are the same as in its own repo (detectors don't depend on each
// other or on file order), every value's evidence is a file in the workspace, and the proposal
// is the first candidate of each field and passes schemas/v1/project.
//
// **Validates: Requirements 3.5**
import { cpSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schemaIssues } from "@mermaide/config";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { detectProject, proposalOf } from "../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Fixtures whose files don't overlap, so any subset can share one folder. */
const DISJOINT = ["node-npm", "rust-workspace", "python-uv", "go", "gradle", "make"] as const;
const ECOSYSTEM = { "node-npm": "node", "rust-workspace": "rust", "python-uv": "python", go: "go", gradle: "gradle", make: "make" } as const;
const alone = Object.fromEntries(DISJOINT.map((name) => [name, detectProject(path.join(here, "fixtures", name))]));

const temp = mkdtempSync(path.join(tmpdir(), "mermaide-project-prop-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let n = 0;

describe("detectProject over any mix of ecosystems", () => {
  it("is deterministic, composable, evidenced, and schema-valid", () => {
    fc.assert(
      fc.property(fc.shuffledSubarray([...DISJOINT], { minLength: 1 }), (names) => {
        const dir = path.join(temp, `mix-${++n}`);
        // Copied in the generated order: file creation order mustn't matter.
        for (const name of names) cpSync(path.join(here, "fixtures", name), dir, { recursive: true });
        const found = detectProject(dir);
        expect(detectProject(dir)).toEqual(found);
        for (const name of names) {
          const own = alone[name];
          expect(found.candidates.filter((candidate) => candidate.ecosystem === ECOSYSTEM[name])).toEqual(own?.candidates);
        }
        for (const candidate of found.candidates) for (const evidence of candidate.evidence) expect(statSync(path.join(dir, evidence.file)).isFile()).toBe(true);
        expect(found.proposal).toEqual(proposalOf(found.candidates));
        for (const [field, value] of Object.entries(found.proposal)) {
          if (field !== "version") expect(found.candidates.find((candidate) => candidate.field === field)?.value).toEqual(value);
        }
        expect(schemaIssues("project", found.proposal)).toEqual([]);
        rmSync(dir, { recursive: true, force: true });
      }),
      { numRuns: 40 },
    );
  });
});
