// Schema versions of the `.mermaide/` file formats (Requirement 52.1, design: "Data lifecycle and
// migrations"). This table says where each format keeps its version and what a file without one
// is. It has no dependencies, so every package that writes a `.mermaide/` file (the config
// compiler, the permission policy, the catalog) can check a file's version before changing it.
// The migrators themselves are in core/packages/config/src/migrations/.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";

/**
 * @typedef {import("./validate.mjs").SchemaName} SchemaName
 * @typedef {{
 *   field: string | undefined,
 *   current: number,
 *   prefix: "" | "v",
 *   missing: "current" | "legacy",
 *   note: string,
 * }} FormatVersion
 * @typedef {{ status: "current", version: number }
 *   | { status: "older", version: number }
 *   | { status: "newer", version: number }
 *   | { status: "unknown", value: unknown }} VersionStatus
 */

/** @type {Readonly<Record<SchemaName, FormatVersion>>} */
export const FORMAT_VERSIONS = Object.freeze({
  // Markdown front-matter: optional, defaults to 1, so files shared with other tools (and
  // mirrored byte for byte by Two-way sync) stay theirs.
  steering: { field: "version", current: 1, prefix: "", missing: "current", note: "optional in front-matter; defaults to 1" },
  agent: { field: "version", current: 1, prefix: "", missing: "current", note: "optional in front-matter; defaults to 1" },
  command: { field: "version", current: 1, prefix: "", missing: "current", note: "optional in front-matter; defaults to 1" },
  pearl: { field: "version", current: 1, prefix: "", missing: "current", note: "optional in front-matter; defaults to 1" },
  // The open Agent Skills format has no schema version (a skill's `metadata.version` is the
  // skill's own). Mermaide reads every SKILL.md as version 1.
  skill: { field: undefined, current: 1, prefix: "", missing: "current", note: "the Agent Skills format has no schema version; read as 1" },
  // Kiro's mcp.json schema, mirrored with `.kiro/settings/mcp.json`: the version is optional.
  mcp: { field: "version", current: 1, prefix: "", missing: "current", note: "optional (Kiro's schema); defaults to 1" },
  // Marketplace manifests: `version` is the package's; `manifestVersion` is the format's.
  package: { field: "manifestVersion", current: 1, prefix: "", missing: "current", note: "manifestVersion; defaults to 1" },
  // Mermaide's own formats: a file without a version is a legacy (v0) file and is migrated.
  hooks: { field: "version", current: 1, prefix: "v", missing: "legacy", note: '"v1", as Kiro writes it' },
  permissions: { field: "version", current: 1, prefix: "", missing: "legacy", note: "required" },
  models: { field: "version", current: 1, prefix: "", missing: "legacy", note: "required" },
  connectors: { field: "version", current: 1, prefix: "", missing: "legacy", note: "required" },
  spec: { field: "version", current: 1, prefix: "", missing: "legacy", note: "required" },
  project: { field: "version", current: 1, prefix: "", missing: "legacy", note: "optional in the schema; a file without one is migrated" },
  memory: { field: "version", current: 1, prefix: "", missing: "current", note: "optional in front-matter; defaults to 1" },
  research: { field: "version", current: 1, prefix: "", missing: "current", note: "required" },
  lock: { field: "version", current: 1, prefix: "", missing: "legacy", note: "required" },
});

/** The version a format's field holds for `version` (hooks write `"v1"`). */
export function versionValue(schema, version) {
  const format = FORMAT_VERSIONS[schema];
  return format.prefix === "v" ? `v${version}` : version;
}

/** How a format writes a version for people: `"v1"` or `1`. */
export function versionLabel(schema, version) {
  return String(versionValue(schema, version));
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A file's version against this build's. Missing is the current version for formats where it's
 * optional, and 0 (legacy) for Mermaide's own formats. A value that isn't a version at all is
 * `unknown`: the schema check reports it.
 * @param {SchemaName} schema
 * @param {unknown} data the parsed file (front-matter for Markdown)
 * @returns {VersionStatus}
 */
export function versionStatus(schema, data) {
  const format = FORMAT_VERSIONS[schema];
  const raw = format.field !== undefined && isRecord(data) ? data[format.field] : undefined;
  let version;
  if (raw === undefined) version = format.missing === "current" ? format.current : 0;
  else if (format.prefix === "v" && typeof raw === "string" && /^v(0|[1-9]\d{0,5})$/.test(raw)) version = Number(raw.slice(1));
  else if (format.prefix === "" && Number.isInteger(raw) && raw >= 0 && raw < 1_000_000) version = raw;
  else return { status: "unknown", value: raw };
  if (version === format.current) return { status: "current", version };
  return version < format.current ? { status: "older", version } : { status: "newer", version };
}

/** The data with its version set to this build's, so a newer file can be checked against the schema this build knows. */
export function asCurrentVersion(schema, data) {
  const format = FORMAT_VERSIONS[schema];
  if (format.field === undefined || !isRecord(data)) return data;
  return { ...data, [format.field]: versionValue(schema, format.current) };
}

/** Why a newer file is read-only, in one sentence for a config problem or a refused write. */
export function newerVersionMessage(schema, version) {
  const format = FORMAT_VERSIONS[schema];
  return `is version ${versionLabel(schema, version)}, newer than this build of Mermaide understands (${versionLabel(schema, format.current)}), so it's read-only: Mermaide won't change it. Update Mermaide to edit it.`;
}

/** `<file>.bak-v<N>`: the copy of a version-N file kept before it's migrated. */
export function backupPath(file, version) {
  return `${file}.bak-v${version}`;
}

/**
 * Copy `file` to `<file>.bak-v<N>` before it's migrated from version N. A backup already there
 * is never overwritten: when it holds the same bytes it's reused, otherwise the copy goes to
 * `<file>.bak-v<N>.2`, `.3`, and so on. Throws when the copy can't be made, so nothing is
 * migrated without one.
 * @returns {string} the backup's path
 */
export function backupBeforeMigration(file, version, privateFile) {
  privateFile?.verify(file);
  const original = readFileSync(file);
  const first = backupPath(file, version);
  for (let n = 1; n < 1000; n += 1) {
    const backup = n === 1 ? first : `${first}.${n}`;
    if (existsSync(backup)) {
      privateFile?.verify(backup);
      if (readFileSync(backup).equals(original)) return backup;
      continue;
    }
    if (privateFile) privateFile.write(backup, original);
    else writeFileSync(backup, original, { flag: "wx", mode: statSync(file).mode & 0o777 });
    return backup;
  }
  throw new Error(`${file} has too many backups; remove some of its .bak-v${version} copies`);
}
