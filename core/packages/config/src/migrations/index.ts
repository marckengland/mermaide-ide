// Config file migrations (R52.1, design: "Data lifecycle and migrations"). Every `.mermaide/`
// format has a schema version (schemas/versions.mjs says where and what a file without one is),
// and a chain of migrators, one per version step (`vN-to-vN+1.ts`). Only v1 is released, so the
// chains hold the legacy v0-to-v1 step for Mermaide's own formats and nothing else.
//
// - An older file is migrated when the config compiler loads it, and before anything writes it:
//   `<file>.bak-v<N>` is written first, then the new text, and the changes are logged.
// - A newer file (from a later Mermaide) is read-only: it loads as far as this build's schema
//   understands it, with a config problem saying so, and no writer changes it
//   (`prepareConfigWrite`).
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { asCurrentVersion, backupBeforeMigration, FORMAT_VERSIONS, newerVersionMessage, versionLabel, versionStatus } from "../../../../../schemas/versions.mjs";
import { writeAtomic } from "../atomic.ts";
import { parseConfig, type FileKind, type SchemaName } from "../validate.ts";
import { MigrationError, type Migrator } from "./types.ts";
import { isKiroIdeHook, V0_TO_V1 } from "./v0-to-v1.ts";

export { FORMAT_VERSIONS, newerVersionMessage, versionStatus } from "../../../../../schemas/versions.mjs";
export { MigrationError, type Migrator, type MigratorInput, type MigratorOutput } from "./types.ts";

/** Each format's migrators, indexed by the version they migrate from (`[0]` is v0 → v1). */
export const CONFIG_MIGRATIONS: Readonly<Record<SchemaName, readonly Migrator[]>> = {
  steering: [],
  agent: [],
  command: [],
  pearl: [],
  skill: [],
  mcp: [],
  package: [],
  hooks: [V0_TO_V1.hooks],
  permissions: [V0_TO_V1.permissions],
  models: [V0_TO_V1.models],
  connectors: [V0_TO_V1.connectors],
  spec: [V0_TO_V1.spec],
  project: [V0_TO_V1.project],
  lock: [V0_TO_V1.lock],
  research: [],
  memory: [],
};

/**
 * Files that are v0 whatever their `version` says: another tool's format under a Mermaide name.
 * A Kiro IDE hook (`when`/`then`, with Kiro's own `"version": "1"`) saved as `hooks/<name>.json`.
 */
const LEGACY_SHAPES: Partial<Readonly<Record<SchemaName, (data: unknown) => boolean>>> = {
  hooks: isKiroIdeHook,
};

/** How each format's files are parsed. */
const SOURCE: Readonly<Record<SchemaName, FileKind["source"]>> = {
  steering: "front-matter",
  agent: "front-matter",
  command: "front-matter",
  pearl: "front-matter",
  skill: "front-matter",
  hooks: "json",
  mcp: "json",
  package: "json",
  spec: "json",
  project: "json",
  lock: "json",
  research: "yaml",
  memory: "front-matter",
  permissions: "yaml",
  models: "yaml",
  connectors: "yaml",
};

const kindOf = (schema: SchemaName): FileKind => ({ schema, source: SOURCE[schema], frontMatterRequired: false });

/** One migrated file, for the log and the compile's snapshot. */
export interface ConfigMigration {
  readonly file: string;
  readonly schema: SchemaName;
  /** Versions as the format writes them (`"v0"` → `"v1"` for hooks, `"0"` → `"1"` otherwise). */
  readonly from: string;
  readonly to: string;
  /** `<file>.bak-v<N>`; missing when the migration only happened in memory. */
  readonly backup?: string;
  readonly changes: readonly string[];
  /** False when the new text couldn't be saved: the file loads migrated in memory and is left as it was. */
  readonly written: boolean;
}

export type Upgrade =
  | { readonly status: "current"; readonly data: unknown }
  | { readonly status: "migrated"; readonly from: number; readonly to: number; readonly text: string; readonly data: unknown; readonly changes: readonly string[] }
  /** From a later Mermaide: `data` has this build's version, so it can be checked and read as far as this build understands it. */
  | { readonly status: "newer"; readonly version: number; readonly data: unknown }
  | { readonly status: "failed"; readonly version: number; readonly message: string }
  /** The version field holds something that isn't a version; the schema check reports it. */
  | { readonly status: "unknown"; readonly data: unknown };

/** Bring a parsed file to this build's version in memory. Nothing is written. */
export function upgradeConfig(input: { readonly schema: SchemaName; readonly text: string; readonly data: unknown; readonly name: string }): Upgrade {
  const { schema, name } = input;
  const found = LEGACY_SHAPES[schema]?.(input.data) ? ({ status: "older", version: 0 } as const) : versionStatus(schema, input.data);
  switch (found.status) {
    case "current":
      return { status: "current", data: input.data };
    case "unknown":
      return { status: "unknown", data: input.data };
    case "newer":
      return { status: "newer", version: found.version, data: asCurrentVersion(schema, input.data) };
    case "older":
      break;
    default: {
      const exhaustive: never = found;
      return exhaustive;
    }
  }
  const target = FORMAT_VERSIONS[schema].current;
  let { text, data } = input;
  const changes: string[] = [];
  for (let version = found.version; version < target; version += 1) {
    const step = CONFIG_MIGRATIONS[schema][version];
    if (!step) return { status: "failed", version: found.version, message: `is version ${versionLabel(schema, found.version)}, and there's no migration from version ${versionLabel(schema, version)}` };
    try {
      const next = step({ text, data, name });
      text = next.text;
      data = parseConfig(text, kindOf(schema));
      changes.push(...next.changes);
    } catch (error) {
      const reason = error instanceof MigrationError ? error.message : `the migration failed: ${error instanceof Error ? error.message : String(error)}`;
      return { status: "failed", version: found.version, message: `is version ${versionLabel(schema, found.version)} and can't be migrated: ${reason}` };
    }
  }
  const after = versionStatus(schema, data);
  if (after.status !== "current") return { status: "failed", version: found.version, message: `is version ${versionLabel(schema, found.version)}, and its migration didn't produce version ${versionLabel(schema, target)}` };
  return { status: "migrated", from: found.version, to: target, text, data, changes };
}

/** The file's name without its extension, as migrators see it (`hooks/lint.json` → `lint`). */
const baseName = (file: string): string => path.basename(file).replace(/\.[^.]+$/, "");

/**
 * Save a migrated file: `<file>.bak-v<N>` first (never overwritten), then the new text through a
 * temp file and a rename. When either fails, the file is left as it was.
 */
export function saveMigration(input: { readonly file: string; readonly schema: SchemaName; readonly upgrade: Extract<Upgrade, { status: "migrated" }> }): { readonly ok: true; readonly migration: ConfigMigration } | { readonly ok: false; readonly migration: ConfigMigration; readonly message: string } {
  const { file, schema, upgrade } = input;
  const base = { file, schema, from: versionLabel(schema, upgrade.from), to: versionLabel(schema, upgrade.to), changes: upgrade.changes };
  let backup: string;
  try {
    backup = backupBeforeMigration(file, upgrade.from);
  } catch (error) {
    return { ok: false, migration: { ...base, written: false }, message: `couldn't be backed up before its migration, so it wasn't changed: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    writeAtomic(file, upgrade.text);
  } catch (error) {
    return { ok: false, migration: { ...base, backup, written: false }, message: `couldn't be saved after its migration: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, migration: { ...base, backup, written: true } };
}

/** Why a writer won't change a file: it's from a newer Mermaide, or it's older and couldn't be migrated. */
export type WriteCheck = { readonly ok: true; readonly migration?: ConfigMigration } | { readonly ok: false; readonly reason: "newer" | "migration"; readonly message: string };

/**
 * Call before changing a `.mermaide/` file. A newer file is refused. An older one is migrated on
 * disk (with its backup) so the writer changes the current format. A missing file, or one that
 * doesn't parse, passes: the writer creates it or reports the parse error itself.
 * `inspectOnly` checks admission without saving a migration, for multi-file preflights.
 */
export function prepareConfigWrite(input: { readonly file: string; readonly schema: SchemaName; readonly inspectOnly?: boolean }): WriteCheck {
  const { file, schema } = input;
  let text: string;
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return { ok: true };
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: true };
  }
  let data: unknown;
  try {
    data = parseConfig(text, kindOf(schema));
  } catch {
    return { ok: true };
  }
  const upgrade = upgradeConfig({ schema, text, data, name: baseName(file) });
  switch (upgrade.status) {
    case "current":
    case "unknown":
      return { ok: true };
    case "newer":
      return { ok: false, reason: "newer", message: `${file} ${newerVersionMessage(schema, upgrade.version)}` };
    case "failed":
      return { ok: false, reason: "migration", message: `${file} ${upgrade.message}, so it isn't changed. Fix it by hand first.` };
    case "migrated": {
      // Sync checks every endpoint before touching either; inspection must not migrate a peer.
      if (input.inspectOnly) return { ok: true };
      const saved = saveMigration({ file, schema, upgrade });
      return saved.ok ? { ok: true, migration: saved.migration } : { ok: false, reason: "migration", message: `${file} ${saved.message}` };
    }
    default: {
      const exhaustive: never = upgrade;
      return exhaustive;
    }
  }
}
