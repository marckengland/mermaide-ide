import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { SupportFile } from "@mermaide/protocol";

const count = z.number().int().min(0).max(128);
const LogRecord = z.object({ version: z.literal(1), at: z.iso.datetime(), event: z.enum(["core_started", "doctor_finished", "support_prepared"]), pass: count, warn: count, fail: count, complete: z.boolean() }).strict();
type LogInput = Omit<z.infer<typeof LogRecord>, "version" | "at">;
const DAY = 24 * 60 * 60_000;

/** Dedicated metadata logs. Raw Core messages, paths and payloads never enter this store. */
export class DoctorLogs {
  readonly #root: string;
  readonly #clock: () => number;
  readonly #identity: { dev: number; ino: number };

  constructor(options: { root: string; base?: string; clock?: () => number }) {
    const base = resolve(options.base ?? dirname(options.root)), child = relative(base, resolve(options.root));
    if (!child || child === ".." || child.startsWith(".." + sep) || isAbsolute(child)) throw new Error("Invalid diagnostic log root.");
    let cursor = realpathSync(base);
    for (const part of child.split(sep)) {
      cursor = join(cursor, part);
      try { const stat = lstatSync(cursor); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Diagnostic log directories must not be linked."); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; mkdirSync(cursor, { mode: 0o700 }); }
    }
    this.#root = cursor; this.#clock = options.clock ?? Date.now; this.#identity = lstatSync(cursor);
  }

  #safe(): void {
    const stat = lstatSync(this.#root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.#identity.dev || stat.ino !== this.#identity.ino || realpathSync(this.#root) !== this.#root) throw new Error("Diagnostic log root changed.");
  }

  #read(day: string): z.infer<typeof LogRecord>[] {
    let fd: number | undefined;
    try {
      this.#safe(); fd = openSync(join(this.#root, day + ".json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const before = fstatSync(fd); if (!before.isFile() || before.size > 128 * 1024) return [];
      const buffer = Buffer.alloc(before.size); let length = 0;
      while (length < buffer.length) { const read = readSync(fd, buffer, length, buffer.length - length, length); if (!read) break; length += read; }
      const after = fstatSync(fd); this.#safe();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || length !== buffer.length) return [];
      const rows: unknown = JSON.parse(buffer.toString("utf8")); if (!Array.isArray(rows) || rows.length > 256) return [];
      return rows.flatMap(row => { const parsed = LogRecord.safeParse(row); return parsed.success && parsed.data.at.slice(0, 10) === day && Date.parse(parsed.data.at) <= this.#clock() ? [parsed.data] : []; });
    } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
  }

  record(input: LogInput): void {
    this.#safe(); const at = new Date(this.#clock()).toISOString(), day = at.slice(0, 10), record = LogRecord.parse({ ...input, version: 1, at });
    const bytes = JSON.stringify([...this.#read(day), record].slice(-256)) + "\n", temporary = join(this.#root, `.doctor-${randomUUID()}.tmp`);
    try { writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 }); this.#safe(); renameSync(temporary, join(this.#root, day + ".json")); }
    finally { try { unlinkSync(temporary); } catch { /* Already published or never created. */ } }
    const oldest = new Date(this.#clock() - 6 * DAY).toISOString().slice(0, 10), directory = opendirSync(this.#root);
    try { for (let i = 0; i < 512; i++) { const entry = directory.readSync(); if (!entry) break; if (/^\d{4}-\d{2}-\d{2}\.json$/.test(entry.name) && entry.name < oldest + ".json" && entry.isFile()) { this.#safe(); unlinkSync(join(this.#root, entry.name)); } } }
    finally { directory.closeSync(); }
  }

  files(): SupportFile[] {
    const files: SupportFile[] = [];
    for (let days = 6; days >= 0; days--) { const day = new Date(this.#clock() - days * DAY).toISOString().slice(0, 10), rows = this.#read(day); if (rows.length) files.push({ name: `logs/${day}.json`, contents: JSON.stringify(rows, null, 2) + "\n" }); }
    return files;
  }
}
