// Validates Mermaide config files against the v1 JSON Schemas (Requirement 43.4).
// The config compiler (task 4.1) uses this module. The CLI wrapper is
// scripts/validate-config.mjs.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
// In the repository the schemas sit next to this file. The bundled Core (core/build.mjs) ships
// them as schemas/v1 next to mermaide.mjs, which is where import.meta.url points once bundled.
const schemaDir = [join(here, "v1"), join(here, "schemas", "v1")].find((dir) => existsSync(dir)) ?? join(here, "v1");

/**
 * @typedef {"steering" | "hooks" | "agent" | "skill" | "command" | "pearl" | "package" | "mcp" | "permissions" | "models" | "connectors" | "spec" | "project" | "lock" | "research" | "memory"} SchemaName
 * @typedef {"prompt-manifest"} RepoSchemaName Schemas for files in the Mermaide repository itself (prompts/manifest.yaml), not in .mermaide/
 * @typedef {{ schema: SchemaName, source: "json" | "yaml" | "front-matter", frontMatterRequired: boolean }} FileKind
 * @typedef {{ path: string, schema: SchemaName | undefined, valid: boolean, errors: string[] }} ValidationResult
 */

/**
 * Which schema applies to a path inside a .mermaide/ folder, given as a
 * forward-slash path relative to that folder.
 * @type {{ pattern: RegExp, kind: FileKind }[]}
 */
const FILE_KINDS = [
  { pattern: /^memory\/mem_[a-f0-9]{32}\.md$/, kind: { schema: "memory", source: "front-matter", frontMatterRequired: true } },
  { pattern: /^settings\/research\.yaml$/, kind: { schema: "research", source: "yaml", frontMatterRequired: false } },
  { pattern: /^steering\/[^/]+\.md$/, kind: { schema: "steering", source: "front-matter", frontMatterRequired: false } },
  { pattern: /^hooks\/[^/]+\.json$/, kind: { schema: "hooks", source: "json", frontMatterRequired: false } },
  { pattern: /^agents\/[^/]+\.md$/, kind: { schema: "agent", source: "front-matter", frontMatterRequired: true } },
  { pattern: /^(skills|pearls\/[^/]+\/skills)\/[^/]+\/SKILL\.md$/, kind: { schema: "skill", source: "front-matter", frontMatterRequired: true } },
  { pattern: /^commands\/[^/]+\.md$/, kind: { schema: "command", source: "front-matter", frontMatterRequired: true } },
  { pattern: /^pearls\/[^/]+\/PEARL\.md$/, kind: { schema: "pearl", source: "front-matter", frontMatterRequired: true } },
  { pattern: /(^|\/)mermaide-package\.json$/, kind: { schema: "package", source: "json", frontMatterRequired: false } },
  { pattern: /^(settings\/mcp\.json|pearls\/[^/]+\/mcp\.json)$/, kind: { schema: "mcp", source: "json", frontMatterRequired: false } },
  { pattern: /^permissions\.yaml$/, kind: { schema: "permissions", source: "yaml", frontMatterRequired: false } },
  { pattern: /^models\.yaml$/, kind: { schema: "models", source: "yaml", frontMatterRequired: false } },
  { pattern: /^catalog\/(models|presets)\/[^/]+\.yaml$/, kind: { schema: "models", source: "yaml", frontMatterRequired: false } },
  { pattern: /^connectors\.yaml$/, kind: { schema: "connectors", source: "yaml", frontMatterRequired: false } },
  { pattern: /^specs\/[^/]+\/spec\.json$/, kind: { schema: "spec", source: "json", frontMatterRequired: false } },
  { pattern: /^project\.json$/, kind: { schema: "project", source: "json", frontMatterRequired: false } },
  { pattern: /^lock\.json$/, kind: { schema: "lock", source: "json", frontMatterRequired: false } },
];

/** @param {string} relativePath forward-slash path relative to .mermaide/ */
export function fileKind(relativePath) {
  return FILE_KINDS.find((entry) => entry.pattern.test(relativePath))?.kind;
}

let ajv;
function compiler() {
  if (ajv) return ajv;
  ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
  addFormats(ajv);
  for (const file of readdirSync(schemaDir).filter((name) => name.endsWith(".schema.json"))) {
    ajv.addSchema(JSON.parse(readFileSync(join(schemaDir, file), "utf8")));
  }
  return ajv;
}

/** @param {SchemaName | RepoSchemaName} name */
export function schemaValidator(name) {
  const validate = compiler().getSchema(`urn:mermaide:schema:v1:${name}`);
  if (!validate) throw new Error(`Unknown schema: ${name}`);
  return validate;
}

/**
 * Split YAML front-matter from a Markdown file.
 * @param {string} text
 * @returns {{ frontMatter: string | undefined, body: string }}
 */
export function splitFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text.replace(/^\uFEFF/, ""));
  return match ? { frontMatter: match[1], body: text.slice(match[0].length) } : { frontMatter: undefined, body: text };
}

/**
 * Parse a file's config data for its kind.
 * @param {string} text
 * @param {FileKind} kind
 * @returns {unknown}
 */
export function parseConfig(text, kind) {
  if (kind.source === "json") return JSON.parse(text);
  if (kind.source === "yaml") return parseYaml(text) ?? {};
  const { frontMatter } = splitFrontMatter(text);
  if (frontMatter === undefined) {
    if (kind.frontMatterRequired) throw new Error("missing YAML front-matter");
    return {};
  }
  return parseYaml(frontMatter) ?? {};
}

/**
 * Validate data against a schema.
 * @param {SchemaName | RepoSchemaName} name
 * @param {unknown} data
 * @returns {string[]} error messages; empty when valid
 */
export function validateData(name, data) {
  const validate = schemaValidator(name);
  if (validate(data)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message}${error.params && "allowedValues" in error.params ? `: ${error.params.allowedValues.join(", ")}` : ""}`);
}

/**
 * Validate one file inside a .mermaide/ folder.
 * @param {string} text file contents
 * @param {string} relativePath path relative to the .mermaide/ folder
 * @returns {ValidationResult}
 */
export function validateFile(text, relativePath) {
  const normalized = relativePath.split(sep).join("/");
  const kind = fileKind(normalized);
  if (!kind) return { path: normalized, schema: undefined, valid: true, errors: [] };
  let data;
  try {
    data = parseConfig(text, kind);
  } catch (error) {
    return { path: normalized, schema: kind.schema, valid: false, errors: [`parse error: ${/** @type {Error} */ (error).message}`] };
  }
  const errors = validateData(kind.schema, data);
  return { path: normalized, schema: kind.schema, valid: errors.length === 0, errors };
}
