// Live validation for the guided hook form (R5.7): the entry is checked against
// `schemas/v1/hooks.schema.json` itself, as the Core checks it before writing. Ajv compiles
// schemas with `new Function`, which the webview's CSP doesn't allow, so this walks the schema
// directly: the keywords the hooks schema uses (type, const, enum, required, properties,
// additionalProperties, minLength, minimum, maximum, oneOf). A test (hooks-form.test.tsx) checks
// that it accepts exactly what the Core accepts on a table of entries. The matcher must also
// compile as a regular expression.
import schema from "../../../../schemas/v1/hooks.schema.json";
import { t } from "../shared/l10n.ts";

export interface FieldIssue {
  /** A JSON pointer into the entry: `/name`, `/action/command`, `""` for the entry. */
  readonly path: string;
  readonly message: string;
}

type Schema = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function typeOk(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    default:
      return true;
  }
}

function typeMessage(type: unknown): string {
  switch (type) {
    case "integer":
      return t("must be a whole number");
    case "string":
      return t("must be text");
    case "boolean":
      return t("must be true or false");
    case "object":
      return t("must be an object");
    default:
      return t("has the wrong type");
  }
}

/** Every issue of `value` against `node`, at `path`. */
function check(node: Schema, value: unknown, path: string, out: FieldIssue[]): void {
  if (Array.isArray(node.oneOf)) {
    const branches = node.oneOf.filter(isRecord);
    const results = branches.map((branch) => {
      const issues: FieldIssue[] = [];
      check(branch, value, path, issues);
      return issues;
    });
    const passing = results.filter((issues) => issues.length === 0).length;
    if (passing === 1) return;
    // Report the branch the value says it is (`type: "command"`), else a general message.
    const chosen = branches.findIndex((branch) => {
      const properties = isRecord(branch.properties) ? branch.properties : {};
      const type = isRecord(properties.type) ? properties.type.const : undefined;
      return isRecord(value) && type !== undefined && value.type === type;
    });
    const detail = chosen >= 0 ? results[chosen] : undefined;
    if (detail && detail.length > 0) out.push(...detail);
    else out.push({ path, message: t("must be a command or an agent prompt") });
    return;
  }
  if (node.type !== undefined && !typeOk(node.type, value)) {
    out.push({ path, message: typeMessage(node.type) });
    return;
  }
  if ("const" in node && value !== node.const) out.push({ path, message: t("must be {0}", JSON.stringify(node.const)) });
  if (Array.isArray(node.enum) && !node.enum.includes(value)) out.push({ path, message: t("must be one of: {0}", node.enum.map(String).join(", ")) });
  if (typeof value === "string" && typeof node.minLength === "number" && value.length < node.minLength) out.push({ path, message: node.minLength === 1 ? t("can't be empty") : t("must be at least {0} characters", node.minLength) });
  if (typeof value === "number" && typeof node.minimum === "number" && value < node.minimum) out.push({ path, message: t("must be at least {0}", node.minimum) });
  if (typeof value === "number" && typeof node.maximum === "number" && value > node.maximum) out.push({ path, message: t("must be at most {0}", node.maximum) });
  if (isRecord(value)) {
    const properties = isRecord(node.properties) ? node.properties : {};
    for (const key of Array.isArray(node.required) ? node.required : []) if (typeof key === "string" && !(key in value)) out.push({ path: `${path}/${key}`, message: t("is required") });
    for (const [key, child] of Object.entries(value)) {
      const sub = properties[key];
      if (isRecord(sub)) check(sub, child, `${path}/${key}`, out);
      else if (node.additionalProperties === false) out.push({ path: `${path}/${key}`, message: t("isn't a hook field") });
    }
  }
}

/** The schema for one entry: `properties.hooks.items`. */
const ENTRY_SCHEMA: Schema = (() => {
  const root: unknown = schema;
  const properties: Schema = isRecord(root) && isRecord(root.properties) ? root.properties : {};
  const hooks: Schema = isRecord(properties.hooks) ? properties.hooks : {};
  return isRecord(hooks.items) ? hooks.items : {};
})();

/** The triggers the schema allows, in its order. */
export const SCHEMA_TRIGGERS: readonly string[] = (() => {
  const properties = isRecord(ENTRY_SCHEMA.properties) ? ENTRY_SCHEMA.properties : {};
  const trigger = isRecord(properties.trigger) ? properties.trigger : {};
  return Array.isArray(trigger.enum) ? trigger.enum.filter((value): value is string => typeof value === "string") : [];
})();

/** Issues of one hook entry: the schema's, then a matcher that doesn't compile. Empty when the Core will take it. */
export function entryIssues(entry: unknown): FieldIssue[] {
  const out: FieldIssue[] = [];
  check(ENTRY_SCHEMA, entry, "", out);
  if (out.length === 0 && isRecord(entry) && typeof entry.matcher === "string") {
    try {
      new RegExp(entry.matcher);
    } catch {
      out.push({ path: "/matcher", message: t("isn't a valid regular expression") });
    }
  }
  return out;
}
