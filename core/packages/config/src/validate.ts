// Every config file is checked against Mermaide's published JSON Schemas (task 1.7,
// schemas/validate.mjs). Problems carry the file and a JSON pointer into it, plus the line for
// parse errors, so the IDE can link to them.
import { fileKind, parseConfig, schemaValidator, splitFrontMatter, type FileKind, type SchemaError, type SchemaName } from "../../../../schemas/validate.mjs";

export { fileKind, parseConfig, splitFrontMatter, type FileKind, type SchemaName };

export interface Issue {
  /** A JSON pointer into the file's data; `""` for the whole file. */
  readonly path: string;
  readonly message: string;
  readonly line?: number;
}

export type Checked = { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly issues: readonly Issue[] };

function describe(error: SchemaError): Issue {
  const params = error.params ?? {};
  const detail =
    "allowedValues" in params && Array.isArray(params.allowedValues)
      ? `: ${params.allowedValues.map(String).join(", ")}`
      : "additionalProperty" in params && typeof params.additionalProperty === "string"
        ? ` (${params.additionalProperty})`
        : "missingProperty" in params && typeof params.missingProperty === "string" && !(error.message ?? "").includes(params.missingProperty)
          ? ` (${params.missingProperty})`
          : "";
  return { path: error.instancePath, message: `${error.message ?? "is invalid"}${detail}` };
}

/** Schema errors for data, in the validator's order, without repeats. */
export function schemaIssues(schema: SchemaName, data: unknown): Issue[] {
  const validate = schemaValidator(schema);
  if (validate(data)) return [];
  const seen = new Set<string>();
  return (validate.errors ?? []).map(describe).filter((issue) => {
    const key = `${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Check parsed data against its schema. */
export function checkData(schema: SchemaName, data: unknown): Checked {
  const issues = schemaIssues(schema, data);
  return issues.length === 0 ? { ok: true, data } : { ok: false, issues };
}

/** The 1-based line of a YAML or JSON parse error, when the parser says. */
function errorLine(error: unknown, kind: FileKind): number | undefined {
  // Front-matter starts on the line after the opening `---`.
  const offset = kind.source === "front-matter" ? 1 : 0;
  if (typeof error === "object" && error !== null && "linePos" in error && Array.isArray(error.linePos)) {
    const first: unknown = error.linePos[0];
    if (typeof first === "object" && first !== null && "line" in first && typeof first.line === "number") return first.line + offset;
  }
  const match = error instanceof Error ? /\bline (\d+)/.exec(error.message) : null;
  return match?.[1] === undefined ? undefined : Number(match[1]) + offset;
}

/** Parse a file's text for its kind and check it against its schema. */
export function checkText(text: string, kind: FileKind): Checked {
  let data: unknown;
  try {
    data = parseConfig(text, kind);
  } catch (error) {
    const line = errorLine(error, kind);
    const message = `doesn't parse: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    return { ok: false, issues: [{ path: "", message, ...(line === undefined ? {} : { line }) }] };
  }
  return checkData(kind.schema, data);
}
