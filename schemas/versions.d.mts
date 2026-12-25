// Types for versions.mjs, for TypeScript callers (the config compiler, the policy, the catalog).
import type { SchemaName } from "./validate.mjs";

export interface FormatVersion {
  /** The field holding the version; undefined when the format has none (SKILL.md). */
  readonly field: string | undefined;
  /** The version this build reads and writes. */
  readonly current: number;
  /** `"v"` when the version is written `"v1"` (hooks). */
  readonly prefix: "" | "v";
  /** What a file without a version is: this build's version, or a legacy (v0) file to migrate. */
  readonly missing: "current" | "legacy";
  readonly note: string;
}

export type VersionStatus =
  | { readonly status: "current"; readonly version: number }
  | { readonly status: "older"; readonly version: number }
  | { readonly status: "newer"; readonly version: number }
  | { readonly status: "unknown"; readonly value: unknown };

export const FORMAT_VERSIONS: Readonly<Record<SchemaName, FormatVersion>>;
export function versionValue(schema: SchemaName, version: number): number | string;
export function versionLabel(schema: SchemaName, version: number): string;
export function versionStatus(schema: SchemaName, data: unknown): VersionStatus;
export function asCurrentVersion(schema: SchemaName, data: unknown): unknown;
export function newerVersionMessage(schema: SchemaName, version: number): string;
export function backupPath(file: string, version: number): string;
export function backupBeforeMigration(file: string, version: number, privateFile?: { verify(path: string): boolean; write(path: string, bytes: Buffer): void }): string;
