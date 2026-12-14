import Database from "better-sqlite3";

/**
 * Why a write failed, in terms the engine can act on.
 * - `full`: disk or database full (SQLITE_FULL). Free space, then restart or recover.
 * - `io`: an I/O error from the OS (SQLITE_IOERR_*).
 * - `readonly`: the database can't be written (SQLITE_READONLY_*, SQLITE_CANTOPEN).
 * - `busy`: another connection held the lock past busy_timeout (SQLITE_BUSY, SQLITE_LOCKED).
 * - `corrupt`: the file is damaged (SQLITE_CORRUPT, SQLITE_NOTADB).
 * - `constraint`: a uniqueness or foreign-key rule was broken; a bug or a race, not an outage.
 * - `other`: anything else SQLite reported.
 */
export type StoreErrorKind = "full" | "io" | "readonly" | "busy" | "corrupt" | "constraint" | "other";

export class StoreError extends Error {
  override readonly name = "StoreError";
  readonly kind: StoreErrorKind;
  /** The SQLite result code, for example `SQLITE_FULL`. */
  readonly code: string;

  constructor(options: { readonly kind: StoreErrorKind; readonly code: string; readonly message: string; readonly cause: unknown }) {
    super(options.message, { cause: options.cause });
    this.kind = options.kind;
    this.code = options.code;
  }
}

export function storeErrorKind(code: string): StoreErrorKind {
  if (code === "SQLITE_FULL") return "full";
  if (code.startsWith("SQLITE_IOERR")) return "io";
  if (code.startsWith("SQLITE_READONLY") || code.startsWith("SQLITE_CANTOPEN")) return "readonly";
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return "busy";
  if (code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB") return "corrupt";
  if (code.startsWith("SQLITE_CONSTRAINT")) return "constraint";
  return "other";
}

/** Run a storage operation and turn SQLite failures into a typed StoreError. Other errors pass through. */
export function guarded<T>(operation: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Database.SqliteError) {
      throw new StoreError({ kind: storeErrorKind(error.code), code: error.code, message: `${operation}: ${error.message}`, cause: error });
    }
    throw error;
  }
}
