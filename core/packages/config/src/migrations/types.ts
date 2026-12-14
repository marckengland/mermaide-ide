// One step of a config format's migration chain: version N to N+1.

export interface MigratorInput {
  /** The file's text, as read. */
  readonly text: string;
  /** The parsed file (front-matter for Markdown). */
  readonly data: unknown;
  /** The file's name without its extension (a hook file's fallback hook name). */
  readonly name: string;
}

export interface MigratorOutput {
  /** The file's text at the next version. */
  readonly text: string;
  /** What changed, for the log (R52.1: "log what changed"). */
  readonly changes: readonly string[];
}

export type Migrator = (input: MigratorInput) => MigratorOutput;

/** A file that can't be migrated: it's reported with this reason and left as it is. */
export class MigrationError extends Error {
  override readonly name = "MigrationError";
}
