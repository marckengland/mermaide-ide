// Property-test offers (task 5.5, R3.6; design: "Property-based tests"). An acceptance criterion
// that describes a testable property gets an offer of an optional `[ ]*` task to write a
// property-based test for it, with the project's framework (project.json `propertyTests`, else
// what the manifests show: fast-check, Hypothesis, proptest, or jqwik).
//
// The detector is a deterministic heuristic over the criterion's text, as the design puts it ("a
// criterion that has the shape 'for all inputs, X holds'"), and the requirements prompt asks for
// exactly that wording. It looks for a quantifier that opens a clause ("for any valid X, …", "…,
// for all inputs, …"), and for the words of the usual properties: round trips, idempotence,
// invariants, inverses, commutativity, order preserved or independent ("regardless of the
// order"), determinism. "for all tasks" in the middle of a sentence (a UI rule) isn't a property.
//
// Nothing is written until the user accepts an offer. A criterion that already has a
// property-test task (a task that references it and says "property" in its title or a detail
// line, as spec-tasks writes them) isn't offered again.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PropertyTestFramework, PropertyTestOffer, Result } from "@mermaide/protocol";
import type { SpecError, SpecLocation, SpecTarget } from "./engine.ts";
import { parseRequirements } from "./requirements.ts";
import { readTasksFile } from "./tasks-file.ts";
import { allTasks, parseTasks, serializeTasks, type Task, type TasksDocument, type TasksLine } from "./tasks.ts";

/** A property's words, in the order they're tried; the first match is the offer's `phrase`. */
const PROPERTY_PATTERNS: readonly RegExp[] = [
  // A quantifier that opens a clause: at the start, after a comma or colon, or after "that"/"SHALL".
  /(?:^|[,;:(]\s*|\b(?:that|shall|holds?)\s+)(for (?:all|any|every)(?: possible| valid| well-formed)?)\b/i,
  /\b(round[- ]?trips?|round[- ]?tripping)\b/i,
  /\b(idempoten(?:t|ce|tly))\b/i,
  /\b(invariants?)\b/i,
  /\b(commutative|associative|symmetric|monotonic(?:ally)?)\b/i,
  /\b(inverse of|undoes|restores the original)\b/i,
  /\b(regardless of (?:the )?(?:order|input|sequence))\b/i,
  /\b(in (?:the )?(?:same|stable|sorted|ascending|descending|original) order|order[- ]preserving|preserves? (?:the )?order)\b/i,
  /\b(byte[- ]for[- ]byte|equals? the original|identical to the (?:original|input))\b/i,
  /\b(deterministic(?:ally)?|the same input (?:always )?(?:gives|yields|produces))\b/i,
  // A composition like parse(serialize(x)).
  /\b(\w+\(\s*\w+\(\s*\w+\s*\)\s*\))/,
];

/** The phrase that makes a criterion's text a testable property, or null. */
export function propertyPhrase(text: string): string | null {
  for (const pattern of PROPERTY_PATTERNS) {
    const found = pattern.exec(text)?.[1];
    if (found) return found.toLowerCase().replace(/\s+/g, " ");
  }
  return null;
}

const PROPERTY_TASK = /\bproperty(?:[- ]based)?\b/i;

/** Whether a task is a property-test task (its title or a detail line says "property"). */
function isPropertyTask(document: TasksDocument, task: Task): boolean {
  return PROPERTY_TASK.test(task.title) || task.details.some((index) => /^\s*[-*+]\s+Property:/i.test(document.lines[index]?.text ?? ""));
}

/** The offers for a spec's requirements.md and tasks.md (or none without requirements). */
export function propertyTestOffers(input: { readonly requirements: string; readonly tasks: TasksDocument | null; readonly framework: PropertyTestFramework | null }): PropertyTestOffer[] {
  const document = input.tasks;
  const tasks = document ? allTasks(document) : [];
  const offers: PropertyTestOffer[] = [];
  for (const requirement of parseRequirements(input.requirements)) {
    for (const criterion of requirement.criteria) {
      const phrase = propertyPhrase(criterion.text);
      if (phrase === null) continue;
      const referencing = tasks.filter((task) => task.requirements.includes(criterion.id));
      if (document && referencing.some((task) => isPropertyTask(document, task))) continue;
      offers.push({ criterion: criterion.id, text: criterion.text, phrase, task: referencing.find((task) => task.id !== undefined)?.id ?? null, framework: input.framework });
    }
  }
  return offers;
}

const FRAMEWORK_NAMES: Readonly<Record<PropertyTestFramework, string>> = { "fast-check": "fast-check", hypothesis: "Hypothesis", proptest: "proptest", jqwik: "jqwik" };
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The id after the numbered children of `parent` (or the top-level tasks): `3.4` after `3.3`. */
function nextId(siblings: readonly Task[], prefix: string): string {
  let max = 0;
  for (const task of siblings) {
    const last = task.id?.split(".").at(-1);
    const n = last === undefined ? Number.NaN : Number.parseInt(last, 10);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}

const leading = (line: TasksLine | undefined): string => /^[ \t]*/.exec(line?.text.replace(/^\uFEFF/, "") ?? "")?.[0] ?? "";

/**
 * tasks.md with one property-test task added for `offer`: the last sub-task of the referencing
 * task's parent, or of the referencing task when it's top-level; a new top-level task when no task
 * references the criterion. Every other line stays as it was.
 */
export function withPropertyTest(document: TasksDocument, offer: PropertyTestOffer): { readonly document: TasksDocument; readonly task: string } {
  const tasks = allTasks(document);
  const referencing = offer.task === null ? undefined : tasks.find((task) => task.id === offer.task);
  const parentOf = (task: Task): Task | undefined => tasks.find((candidate) => candidate.children.includes(task));
  const parent = referencing ? (referencing.depth === 0 ? referencing : parentOf(referencing)) : undefined;
  let id: string;
  let indent: string;
  let after: number;
  if (parent?.id !== undefined) {
    id = nextId(parent.children, `${parent.id}.`);
    const first = parent.children[0];
    indent = first ? leading(document.lines[first.line]) : `${leading(document.lines[parent.line])}  `;
    after = parent.end;
  } else {
    id = nextId(document.tasks, "");
    const last = document.tasks.at(-1);
    indent = last ? leading(document.lines[last.line]) : "";
    after = last ? last.end : document.lines.length - 1;
  }
  const top = parent?.id === undefined;
  const framework = offer.framework ? `Use ${FRAMEWORK_NAMES[offer.framework]}, the project's property-testing library` : "Use the project's property-testing library (fast-check, Hypothesis, proptest, or jqwik)";
  const added = [`${indent}- [ ]* ${id}${top ? "." : ""} Write a property test for criterion ${offer.criterion}`, `${indent}  - Property: ${clip(offer.text, 400)}`, `${indent}  - ${framework}`, `${indent}  - _Requirements: ${offer.criterion}_`];
  const lines: { text: string; eol: TasksLine["eol"] }[] = document.lines.map((line) => ({ text: line.text, eol: line.eol }));
  const eol = lines.find((line) => line.eol !== "")?.eol ?? "\n";
  const at = Math.min(after, lines.length - 1);
  const inserted = added.map((text) => ({ text, eol }));
  // At the end of a file without a final newline, the new last line has none either.
  const previous = lines[at];
  if (previous && previous.eol === "") {
    previous.eol = eol;
    const last = inserted.at(-1);
    if (last) last.eol = "";
  }
  lines.splice(at + 1, 0, ...inserted);
  return { document: parseTasks(lines.map((line) => line.text + line.eol).join("")), task: id };
}

/** The spec engine, as the offers need it (`SpecEngine`). */
export interface PropertyTestSpecs {
  locate(target: SpecTarget): Result<Pick<SpecLocation, "dir">, SpecError>;
  reviseTasks<T>(target: SpecTarget, revise: (input: { readonly tasks: TasksDocument; readonly requirements: string | null }) => Result<{ readonly text: string; readonly value: T }, SpecError>): Result<T, SpecError>;
}

export interface PropertyTestsOptions {
  readonly specs: PropertyTestSpecs;
  /** The project's property-testing library (project.json `propertyTests`, else detected), or null. */
  readonly framework?: () => PropertyTestFramework | null;
}

/** The offers of a spec and accepting them (the Core's `/specs/:id/property-tests` routes). */
export class PropertyTests {
  readonly #options: PropertyTestsOptions;

  constructor(options: PropertyTestsOptions) {
    this.#options = options;
  }

  /** The criteria on offer now (none without requirements.md). Reads only. */
  offers(target: SpecTarget): Result<PropertyTestOffer[], SpecError> {
    const located = this.#options.specs.locate(target);
    if (!located.ok) return located;
    let requirements: string;
    try {
      requirements = readFileSync(path.join(located.value.dir, "requirements.md"), "utf8");
    } catch {
      return { ok: true, value: [] };
    }
    const read = readTasksFile(path.join(located.value.dir, "tasks.md"));
    if (!read.ok && read.reason !== "missing") return { ok: false, error: { kind: "storage", message: read.message } };
    return { ok: true, value: propertyTestOffers({ requirements, tasks: read.ok ? read.document : null, framework: this.#framework() }) };
  }

  /** Add a property-test task for each accepted criterion, in the order given. */
  add(target: SpecTarget, criteria: readonly string[]): Result<{ readonly added: { readonly criterion: string; readonly task: string }[]; readonly offers: PropertyTestOffer[] }, SpecError> {
    const framework = this.#framework();
    return this.#options.specs.reviseTasks(target, ({ tasks, requirements }) => {
      if (requirements === null) return { ok: false, error: { kind: "conflict", message: "This spec has no requirements.md, so nothing is on offer." } };
      const offers = propertyTestOffers({ requirements, tasks, framework });
      const unknown = [...new Set(criteria)].filter((criterion) => !offers.some((offer) => offer.criterion === criterion));
      if (unknown.length > 0) return { ok: false, error: { kind: "invalid_input", message: `criteria: not on offer: ${unknown.join(", ")} (not a criterion that describes a property, or it already has a property-test task)` } };
      let document = tasks;
      const added: { criterion: string; task: string }[] = [];
      for (const criterion of new Set(criteria)) {
        const offer = offers.find((candidate) => candidate.criterion === criterion);
        if (!offer) continue;
        const next = withPropertyTest(document, offer);
        document = next.document;
        added.push({ criterion, task: next.task });
      }
      return { ok: true, value: { text: serializeTasks(document), value: { added, offers: propertyTestOffers({ requirements, tasks: document, framework }) } } };
    });
  }

  #framework(): PropertyTestFramework | null {
    try {
      return this.#options.framework?.() ?? null;
    } catch {
      return null;
    }
  }
}
