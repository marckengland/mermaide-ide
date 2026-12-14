// R3.6: the property detector on fixture criteria, the offers for a spec's requirements and
// tasks, and where an accepted offer's task goes in tasks.md (every other line kept).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PropertyTestOffer } from "@mermaide/protocol";
import { parseTasks, propertyPhrase, propertyTestOffers, serializeTasks, withPropertyTest } from "../src/index.ts";

describe("propertyPhrase", () => {
  it.each([
    ["For any valid tasks.md, serializeTasks(parseTasks(x)) SHALL equal x.", "for any valid"],
    ["THE parser SHALL, for all inputs, return the same tree.", "for all"],
    ["WHEN a document is saved, THE Core SHALL hold that for every byte sequence the file is written unchanged.", "for every"],
    ["THE export SHALL round-trip through the importer without loss.", "round-trip"],
    ["THE formatter SHALL be idempotent.", "idempotent"],
    ["THE queue SHALL keep the invariant that no task runs twice.", "invariant"],
    ["THE merge SHALL be commutative.", "commutative"],
    ["THE result SHALL be the same regardless of the order the files are read in.", "regardless of the order"],
    ["THE list SHALL keep entries in the same order they were added.", "in the same order"],
    ["THE status write SHALL leave the file byte-for-byte as it was except for the marker.", "byte-for-byte"],
    ["THE hash SHALL be deterministic.", "deterministic"],
    ["decode(encode(x)) SHALL equal x.", "decode(encode(x))"],
  ])("finds a property in %j", (text, phrase) => {
    expect(propertyPhrase(text)).toBe(phrase);
  });

  it.each([
    "WHEN the user starts a Spec session, THE Agent Core SHALL write requirements.md, then wait for approval.",
    "THE IDE SHALL show a Start task action for all tasks.",
    "WHEN a task completes, THE Agent Core SHALL run the project's build and the tests linked to that task.",
    "THE CLI SHALL print the version and exit.",
    "IF the key is missing, THEN THE Core SHALL answer 401.",
  ])("finds none in %j", (text) => {
    expect(propertyPhrase(text)).toBeNull();
  });
});

const REQUIREMENTS = `# Requirements
### Requirement 1: Parsing
#### Acceptance Criteria
1. THE parser SHALL, for any valid document, print it back to the same text.
2. WHEN the user saves, THE IDE SHALL show a toast.
### Requirement 2: Formatting
#### Acceptance Criteria
1. THE formatter SHALL be idempotent.
2. THE sorter SHALL keep equal entries in the same order.
### Requirement 3: Hashing
#### Acceptance Criteria
1. THE hash SHALL be deterministic.
`;
const TASKS = `# Implementation Plan
- [ ] 1. Parser
  - [x] 1.1 Write the parser
    - _Requirements: 1.1, 1.2_
  - [ ] 1.2 Wire it in
- [ ] 2. Formatter
  - _Requirements: 2.1_
- [ ] 3. Sorter
  - [ ] 3.1 Sort
    - _Requirements: 2.2_
  - [ ]* 3.2 Write property-based tests for the sort
    - Property: for any list, equal entries keep their order
    - _Requirements: 2.2_
## Notes
Kept as it is.
`;

describe("propertyTestOffers", () => {
  it("offers the criteria that describe a property and have no property-test task, next to the task that references them", () => {
    expect(propertyTestOffers({ requirements: REQUIREMENTS, tasks: parseTasks(TASKS), framework: "fast-check" })).toEqual([
      { criterion: "1.1", text: "THE parser SHALL, for any valid document, print it back to the same text.", phrase: "for any valid", task: "1.1", framework: "fast-check" },
      { criterion: "2.1", text: "THE formatter SHALL be idempotent.", phrase: "idempotent", task: "2", framework: "fast-check" },
      { criterion: "3.1", text: "THE hash SHALL be deterministic.", phrase: "deterministic", task: null, framework: "fast-check" },
    ]);
    // Without tasks.md, every property criterion is on offer.
    expect(propertyTestOffers({ requirements: REQUIREMENTS, tasks: null, framework: null }).map((offer) => [offer.criterion, offer.task])).toEqual([
      ["1.1", null],
      ["2.1", null],
      ["2.2", null],
      ["3.1", null],
    ]);
  });
});

describe("withPropertyTest", () => {
  const offers = propertyTestOffers({ requirements: REQUIREMENTS, tasks: parseTasks(TASKS), framework: "fast-check" });
  const offer = (criterion: string): PropertyTestOffer => {
    const found = offers.find((candidate) => candidate.criterion === criterion);
    if (!found) throw new Error(`no offer for ${criterion}`);
    return found;
  };

  it("adds a sibling sub-task, a sub-task of a top-level task, or a new top-level task", () => {
    let document = parseTasks(TASKS);
    const ids: string[] = [];
    for (const criterion of ["1.1", "2.1", "3.1"]) {
      const next = withPropertyTest(document, offer(criterion));
      document = next.document;
      ids.push(next.task);
    }
    expect(ids).toEqual(["1.3", "2.1", "4"]);
    expect(serializeTasks(document)).toBe(`# Implementation Plan
- [ ] 1. Parser
  - [x] 1.1 Write the parser
    - _Requirements: 1.1, 1.2_
  - [ ] 1.2 Wire it in
  - [ ]* 1.3 Write a property test for criterion 1.1
    - Property: THE parser SHALL, for any valid document, print it back to the same text.
    - Use fast-check, the project's property-testing library
    - _Requirements: 1.1_
- [ ] 2. Formatter
  - _Requirements: 2.1_
  - [ ]* 2.1 Write a property test for criterion 2.1
    - Property: THE formatter SHALL be idempotent.
    - Use fast-check, the project's property-testing library
    - _Requirements: 2.1_
- [ ] 3. Sorter
  - [ ] 3.1 Sort
    - _Requirements: 2.2_
  - [ ]* 3.2 Write property-based tests for the sort
    - Property: for any list, equal entries keep their order
    - _Requirements: 2.2_
- [ ]* 4. Write a property test for criterion 3.1
  - Property: THE hash SHALL be deterministic.
  - Use fast-check, the project's property-testing library
  - _Requirements: 3.1_
## Notes
Kept as it is.
`);
    // Once added, they aren't offered again.
    expect(propertyTestOffers({ requirements: REQUIREMENTS, tasks: document, framework: "fast-check" })).toEqual([]);
  });

  it("keeps CRLF endings and a missing final newline", () => {
    const crlf = "- [ ] 1. Parser\r\n  - [ ] 1.1 Parse\r\n    - _Requirements: 1.1_";
    const next = withPropertyTest(parseTasks(crlf), { ...offer("1.1"), framework: null });
    expect(serializeTasks(next.document)).toBe(
      "- [ ] 1. Parser\r\n  - [ ] 1.1 Parse\r\n    - _Requirements: 1.1_\r\n  - [ ]* 1.2 Write a property test for criterion 1.1\r\n    - Property: THE parser SHALL, for any valid document, print it back to the same text.\r\n    - Use the project's property-testing library (fast-check, Hypothesis, proptest, or jqwik)\r\n    - _Requirements: 1.1_",
    );
  });

  // For any tasks.md made of numbered tasks and sub-tasks, adding an offer's task only inserts its four lines.
  it("inserts four lines and keeps every other line as it was", () => {
    const tree = fc.array(fc.record({ subtasks: fc.nat({ max: 3 }), references: fc.boolean(), text: fc.stringMatching(/^[a-z ]{1,12}$/) }), { minLength: 1, maxLength: 5 });
    fc.assert(
      fc.property(tree, fc.constantFrom("\n", "\r\n"), fc.boolean(), (tops, eol, trailing) => {
        const lines: string[] = [];
        tops.forEach((top, i) => {
          lines.push(`- [ ] ${i + 1}. ${top.text}`);
          for (let j = 1; j <= top.subtasks; j++) lines.push(`  - [ ] ${i + 1}.${j} step`, ...(top.references ? ["    - _Requirements: 1.1_"] : []));
        });
        const source = lines.join(eol) + (trailing ? eol : "");
        // A one-line file without an ending doesn't say which ending it uses (`\n` is added then).
        fc.pre(source.includes(eol));
        const document = parseTasks(source);
        const referencing = propertyTestOffers({ requirements: REQUIREMENTS, tasks: document, framework: null }).find((candidate) => candidate.criterion === "1.1");
        if (!referencing) return false;
        const after = serializeTasks(withPropertyTest(document, referencing).document).split(eol);
        const before = source.split(eol);
        const start = after.findIndex((line) => line.includes("Write a property test for criterion 1.1"));
        return start >= 0 && [...after.slice(0, start), ...after.slice(start + 4)].join(eol) === before.join(eol);
      }),
    );
  });
});
