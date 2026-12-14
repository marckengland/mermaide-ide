// Legacy (v0) to v1 (R52.1). Version 1 is the first released format, so v0 is a file of one of
// Mermaide's own formats with no `version` (schemas/versions.mjs, `missing: "legacy"`): a
// hand-written file that left it out, or a file in the shape another tool uses that was put in
// `.mermaide/` as is. Each migrator gets the file's text and parsed data and returns the v1
// text, keeping YAML comments and layout where it can, and says what it changed.
import { Document, isMap, isScalar, parseDocument, type ParsedNode } from "yaml";
import { mapKiroIdeHook, mapKiroPermissions } from "../kiro.ts";
import { MigrationError, type Migrator } from "./types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Put `version` first in a YAML mapping, keeping the rest of the file (comments included). */
function yamlWithVersion(text: string, version: number): string {
  const document = parseDocument(text);
  if (document.errors.length > 0) throw new MigrationError(`doesn't parse: ${document.errors[0]?.message ?? "parse error"}`);
  if (document.contents === null) return new Document({ version }).toString();
  if (!isMap(document.contents)) throw new MigrationError("isn't a YAML mapping");
  const pair = document.createPair<ParsedNode, ParsedNode>("version", version);
  // A comment above the first key is the file's header: it stays at the top, above the version.
  const first = document.contents.items[0];
  if (first && isScalar(first.key) && isScalar(pair.key) && first.key.commentBefore) {
    pair.key.commentBefore = first.key.commentBefore;
    first.key.commentBefore = null;
  }
  document.contents.items.unshift(pair);
  return document.toString();
}

/** A JSON object with `version` first, written the way Mermaide writes JSON (two spaces, a final newline). */
function jsonWithVersion(data: unknown, version: number | string): string {
  if (!isRecord(data)) throw new MigrationError("isn't a JSON object");
  const { version: _drop, ...rest } = data;
  return `${JSON.stringify({ version, ...rest }, null, 2)}\n`;
}

/** Kiro's permission rules use `capability` and `effect`; Mermaide's use `kind` and `decision`. */
const hasKiroRules = (data: unknown): boolean => isRecord(data) && Array.isArray(data.rules) && data.rules.some((rule) => isRecord(rule) && ("capability" in rule || "effect" in rule));

const permissions: Migrator = ({ text, data }) => {
  if (hasKiroRules(data)) {
    // Kiro's permissions.yaml, copied in as is: its rules are converted the way Import once does.
    const mapped = mapKiroPermissions(data);
    if (!mapped.ok) throw new MigrationError(`looks like Kiro's permissions.yaml but can't be converted: ${mapped.reason}`);
    const rules = isRecord(mapped.value) && Array.isArray(mapped.value.rules) ? mapped.value.rules.length : 0;
    const header = "# Converted from Kiro's permissions format by Mermaide's v0-to-v1 migration.\n";
    return { text: header + new Document(mapped.value).toString(), changes: [`converted Kiro's rules (capability/effect/match) to ${rules} Mermaide rule${rules === 1 ? "" : "s"} (kind/decision/pattern)`, ...mapped.notes, "added version: 1"] };
  }
  return { text: yamlWithVersion(text, 1), changes: ["added version: 1"] };
};

/** A Kiro IDE `.kiro.hook` file's shape: one hook with `when` and `then`, and no `hooks` list. */
export const isKiroIdeHook = (data: unknown): boolean => isRecord(data) && ("when" in data || "then" in data) && !("hooks" in data);

const hooks: Migrator = ({ data, name }) => {
  if (isKiroIdeHook(data)) {
    // A Kiro IDE `.kiro.hook` file saved as `hooks/<name>.json`: converted the way Import once does.
    const mapped = mapKiroIdeHook(data, name);
    if (!mapped.ok) throw new MigrationError(`looks like a Kiro IDE hook (.kiro.hook) but can't be converted: ${mapped.reason}`);
    return { text: `${JSON.stringify(mapped.value, null, 2)}\n`, changes: ["converted a Kiro IDE hook (when/then) to a v1 hook file", ...mapped.notes, 'added version: "v1"'] };
  }
  return { text: jsonWithVersion(data, "v1"), changes: ['added version: "v1"'] };
};

const yamlVersion: Migrator = ({ text }) => ({ text: yamlWithVersion(text, 1), changes: ["added version: 1"] });
const jsonVersion: Migrator = ({ data }) => ({ text: jsonWithVersion(data, 1), changes: ['added "version": 1'] });
/** A v0 spec.json said `"workflow": "feature"`; v1 names Kiro's feature workflow `requirements-first` (task 5.1). */
const spec: Migrator = ({ data }) => {
  if (!isRecord(data) || data.workflow !== "feature") return { text: jsonWithVersion(data, 1), changes: ['added "version": 1'] };
  return { text: jsonWithVersion({ ...data, workflow: "requirements-first" }, 1), changes: ['renamed workflow "feature" to "requirements-first"', 'added "version": 1'] };
};

/** v0 → v1 for each format that has a legacy version. */
export const V0_TO_V1 = {
  permissions,
  hooks,
  models: yamlVersion,
  connectors: yamlVersion,
  spec,
  project: jsonVersion,
  lock: jsonVersion,
} as const satisfies Readonly<Record<string, Migrator>>;
