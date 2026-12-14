// The routes' zod mirror of project.json (`ProjectFileData` in @mermaide/protocol) accepts
// exactly what schemas/v1/project.schema.json (the design's schema) accepts.
//
// **Validates: Requirements 3.5**
import { schemaIssues } from "@mermaide/config";
import { ProjectFileData } from "@mermaide/protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const text = fc.oneof(fc.constant(""), fc.string({ maxLength: 12 }), fc.constantFrom("{test} -t {pattern}", "npm test"));
const port = fc.oneof(fc.integer({ min: -1, max: 70000 }), fc.constant(1.5));
const project = fc.record(
  {
    version: fc.constantFrom(1, 2),
    build: text,
    test: text,
    typecheck: text,
    lint: text,
    format: text,
    testFilter: text,
    propertyTests: fc.constantFrom("fast-check", "hypothesis", "proptest", "jqwik", "quickcheck"),
    dev: fc.record({ command: text, port, ready: text, extra: fc.constant(true) }, { requiredKeys: [] }),
    ports: fc.dictionary(fc.string({ maxLength: 4 }), port, { maxKeys: 2 }),
    unknown: fc.constant("x"),
  },
  { requiredKeys: [] },
);

describe("ProjectFileData", () => {
  it("agrees with schemas/v1/project on any object", () => {
    fc.assert(
      fc.property(project, (data) => {
        expect(ProjectFileData.safeParse(data).success).toBe(schemaIssues("project", data).length === 0);
      }),
      { numRuns: 400 },
    );
  });

  it("accepts the design's example", () => {
    const example = { build: "npm run build", test: "npm test --", typecheck: "npx tsc --noEmit", lint: "npm run lint", dev: { command: "npm run dev", port: 5173, ready: "Local:" }, testFilter: '{test} -t "{pattern}"' };
    expect(schemaIssues("project", example)).toEqual([]);
    expect(ProjectFileData.parse(example)).toEqual(example);
  });
});
