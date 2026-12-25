import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeSync, type Stats } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AuditBody, AuditInput, AuditQuery, AuditRecord, type AuditHealth, type AuditPage } from "@mermaide/protocol";
import { acquireExclusiveLock } from "./database.ts";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath } from "./windows-privacy.ts";

const ZERO = "0".repeat(64), APPLICATION = 0x4d415544, MAX_LINE = 2048;
const digest = (text: string) => createHash("sha256").update("mermaide.actions.v1\n" + text).digest("hex");
const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
class Invalid extends Error {}
class Limited extends Error {}
class Busy extends Error {}
export class AuditUnavailable extends Error { constructor() { super("Audit evidence is unavailable. Inspect Doctor before starting more work."); } }
/** No receipt was admitted: a bounded lock refusal is safe to retry. */
export class AuditBusy extends AuditUnavailable {}
type Meta = { seq: number; bytes: number; fingerprint: string | null };
type Receipt = { seq: number; line: string; hash: string };
interface Options { directory: string; readonly?: boolean; clock?: () => number }
const privateStat = (s: Stats, directory = false) => { if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) || process.platform !== "win32" && ((process.getuid && s.uid !== process.getuid()) || s.mode & 0o077)) throw new AuditUnavailable(); return s; };
const privateEntry = (path: string, directory = false) => {
  if (process.platform === "win32") verifyWindowsPrivatePath(path, directory);
  return privateStat(lstatSync(path), directory);
};
const fingerprint = (fd: number) => { const s = fstatSync(fd, { bigint: true }); return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":"); };

/** Private receipt ledger plus an append-only JSONL projection, shared by all Cores in one data directory. */
export class ActionAuditLog {
  readonly path: string;
  readonly ledgerPath: string;
  readonly #o: Options;
  readonly #directory: string;
  readonly #lockPath: string;
  constructor(options: Options) {
    this.#o = options;
    if (!options.readonly) {
      if (process.platform === "win32") ensureWindowsPrivateDirectory(options.directory);
      else mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    }
    this.#directory = options.directory; this.path = join(options.directory, "actions.jsonl"); this.ledgerPath = join(options.directory, "actions.db"); this.#lockPath = join(options.directory, "actions.lock.db");
  }
  #directorySafe() { privateEntry(this.#directory, true); if (realpathSync(this.#directory) !== this.#directory) throw new AuditUnavailable(); }
  #file(path: string, create: boolean) {
    if (create) {
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current) return privateEntry(path);
      try {
        const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { fsyncSync(fd); } finally { closeSync(fd); }
        if (process.platform !== "win32") {
          const parent = openSync(this.#directory, constants.O_RDONLY | constants.O_NOFOLLOW);
          try { fsyncSync(parent); } finally { closeSync(parent); }
        }
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    return privateEntry(path);
  }
  #open(create: boolean): Database.Database {
    this.#file(this.ledgerPath, create);
    if (process.platform === "win32") for (const suffix of ["-wal", "-shm", "-journal"]) verifyExistingWindowsPrivateFile(this.ledgerPath + suffix);
    const db = new Database(this.ledgerPath, { timeout: 250, fileMustExist: true });
    try {
      const app = db.pragma("application_id", { simple: true }), version = db.pragma("user_version", { simple: true });
      if (app === 0 && create && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) {
        db.pragma("synchronous = FULL");
        db.transaction(() => { db.exec(`CREATE TABLE receipts(seq INTEGER PRIMARY KEY,workspace TEXT NOT NULL,line TEXT NOT NULL,hash TEXT NOT NULL); CREATE INDEX receipts_workspace ON receipts(workspace,seq); CREATE TABLE projection(id INTEGER PRIMARY KEY CHECK(id=1),seq INTEGER NOT NULL,bytes INTEGER NOT NULL,fingerprint TEXT); INSERT INTO projection VALUES(1,0,0,NULL); PRAGMA application_id=${APPLICATION}; PRAGMA user_version=1;`); })();
      } else if (app !== APPLICATION || version !== 1) throw new AuditUnavailable();
      db.pragma("synchronous = FULL"); this.#file(this.ledgerPath, false); return db;
    } catch (e) { db.close(); throw e; }
  }
  #locked<T>(create: boolean, fn: (db: Database.Database, fd: number) => T): T {
    this.#directorySafe(); this.#file(this.#lockPath, create);
    const lock = acquireExclusiveLock(this.#lockPath, create ? 5000 : 250); if (!lock) throw new Busy();
    let db: Database.Database | undefined, fd: number | undefined;
    try {
      this.#directorySafe(); this.#file(this.#lockPath, false); db = this.#open(create);
      const meta = this.#meta(db); const canCreate = create && meta.seq === 0 && !db.prepare("SELECT 1 FROM receipts LIMIT 1").get();
      const before = this.#file(this.path, canCreate);
      fd = openSync(this.path, constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_RDWR | constants.O_APPEND : constants.O_RDONLY));
      const opened = fstatSync(fd); if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1) throw new AuditUnavailable();
      const initial = fingerprint(fd);
      const value = fn(db, fd);
      if (!create && fingerprint(fd) !== initial || create && fingerprint(fd) !== this.#meta(db).fingerprint) throw new Invalid();
      this.#directorySafe(); const current = privateEntry(this.path); if (current.ino !== opened.ino || current.dev !== opened.dev) throw new Invalid(); return value;
    } finally { if (fd !== undefined) closeSync(fd); db?.close(); lock.release(); }
  }
  #meta(db: Database.Database): Meta {
    const m = db.prepare("SELECT seq,bytes,fingerprint FROM projection WHERE id=1").get() as Meta | undefined;
    if (!m || !Number.isSafeInteger(m.seq) || m.seq < 0 || !Number.isSafeInteger(m.bytes) || m.bytes < 0 || !(m.fingerprint === null || typeof m.fingerprint === "string")) throw new Invalid(); return m;
  }
  #last(db: Database.Database): Receipt | undefined { return db.prepare("SELECT seq,line,hash FROM receipts ORDER BY seq DESC LIMIT 1").get() as Receipt | undefined; }
  #record(line: string, seq: number, prev: string): AuditRecord {
    let value: AuditRecord; try { value = AuditRecord.parse(JSON.parse(line)); } catch { throw new Invalid(); }
    const { hash, ...body } = value;
    if (value.seq !== seq || value.prev !== prev || digest(JSON.stringify(body)) !== hash || JSON.stringify(value) !== line || Buffer.byteLength(line) > MAX_LINE) throw new Invalid(); return value;
  }
  #scan(db: Database.Database, fd: number, meta: Meta, maxBytes: number, deadline: number, signal?: AbortSignal): number {
    if (meta.bytes > maxBytes) throw new Limited();
    const rows = db.prepare("SELECT seq,line,hash FROM receipts WHERE seq<=? ORDER BY seq").iterate(meta.seq);
    let offset = 0, seq = 0, prev = ZERO, carry = Buffer.alloc(0);
    try { while (offset < meta.bytes) {
      if (performance.now() > deadline || signal?.aborted) throw new Limited();
      const chunk = Buffer.alloc(Math.min(65_536, meta.bytes - offset)), count = readSync(fd, chunk, 0, chunk.length, offset); if (!count) throw new Invalid(); offset += count; carry = Buffer.concat([carry, chunk.subarray(0, count)]);
      for (;;) { const end = carry.indexOf(10); if (end < 0) break; const bytes = carry.subarray(0, end), line = bytes.toString("utf8"); carry = carry.subarray(end + 1); if (bytes.length > MAX_LINE || !Buffer.from(line).equals(bytes)) throw new Invalid(); const row = rows.next(); const record = this.#record(line, ++seq, prev); if (row.done || (row.value as Receipt).line !== line || (row.value as Receipt).hash !== record.hash) throw new Invalid(); prev = record.hash; }
      if (carry.length > MAX_LINE) throw new Invalid();
    }
    if (carry.length || seq !== meta.seq || !rows.next().done) throw new Invalid();
    } finally { rows.return?.(); }
    const anchor = meta.seq ? db.prepare("SELECT hash FROM receipts WHERE seq=?").get(meta.seq) as { hash: string } | undefined : undefined;
    if (prev !== (anchor?.hash ?? ZERO)) throw new Invalid(); return seq;
  }
  #projection(db: Database.Database, fd: number, repair: boolean, full: boolean, maxBytes: number, deadline: number, signal?: AbortSignal): AuditHealth {
    let meta = this.#meta(db), checked = 0;
    const size = fstatSync(fd).size; if (size < meta.bytes) throw new Invalid();
    if (full || fingerprint(fd) !== meta.fingerprint) checked = this.#scan(db, fd, meta, maxBytes, deadline, signal);
    else if (meta.seq > 0) { const row = db.prepare("SELECT line FROM receipts WHERE seq=?").get(meta.seq) as { line: string } | undefined; if (!row) throw new Invalid(); const bytes = Buffer.from(row.line + "\n"), tail = Buffer.alloc(bytes.length); if (readSync(fd, tail, 0, tail.length, meta.bytes - bytes.length) !== tail.length || !tail.equals(bytes)) throw new Invalid(); }
    const pending = db.prepare("SELECT seq,line,hash FROM receipts WHERE seq>? ORDER BY seq").all(meta.seq) as Receipt[];
    if (pending.length > 1) throw new Invalid(); // One committed receipt is published before the next admission.
    const bytes = Buffer.from(pending.map(r => r.line + "\n").join("")), remainder = size - meta.bytes;
    if (remainder > bytes.length) throw new Invalid();
    if (bytes.length) {
      const prior = meta.seq ? db.prepare("SELECT hash FROM receipts WHERE seq=?").get(meta.seq) as { hash: string } : { hash: ZERO };
      if (this.#record(pending[0]!.line, meta.seq + 1, prior.hash).hash !== pending[0]!.hash) throw new Invalid();
      const existing = Buffer.alloc(remainder); if (readSync(fd, existing, 0, existing.length, meta.bytes) !== remainder || !existing.equals(bytes.subarray(0, remainder))) throw new Invalid();
      if (repair) {
        let offset = remainder; while (offset < bytes.length) { const n = writeSync(fd, bytes, offset, bytes.length - offset); if (!n) throw new AuditUnavailable(); offset += n; } fsyncSync(fd);
        meta = { seq: pending[0]!.seq, bytes: meta.bytes + bytes.length, fingerprint: fingerprint(fd) };
        if (fstatSync(fd).size !== meta.bytes) throw new Invalid();
        const tail = Buffer.alloc(bytes.length); if (readSync(fd,tail,0,tail.length,meta.bytes-bytes.length)!==tail.length || !tail.equals(bytes) || fingerprint(fd)!==meta.fingerprint) throw new Invalid();
        db.prepare("UPDATE projection SET seq=?,bytes=?,fingerprint=? WHERE id=1").run(meta.seq, meta.bytes, meta.fingerprint);
      }
    }
    const last = this.#last(db);
    if (meta.seq > (last?.seq ?? 0)) throw new Invalid();
    return { state: pending.length && !repair ? "pending" : "healthy", entries: last?.seq ?? 0, published: meta.seq, head: last?.hash ?? null, checked, verification: full ? "full" : "head", complete: !(pending.length && !repair) };
  }
  append(workspace: string, input: AuditInput): AuditRecord {
    if (this.#o.readonly) throw new AuditUnavailable();
    try {
      const parsed = AuditInput.parse(input); if (!/^[a-f0-9]{32}$/.test(workspace)) throw new Invalid();
      return this.#locked(true, (db, fd) => {
        this.#projection(db, fd, true, false, Number.MAX_SAFE_INTEGER, performance.now() + 3000);
        const previous = this.#last(db), body = AuditBody.parse({ ...parsed, v: 1, seq: (previous?.seq ?? 0) + 1, workspace, at: new Date((this.#o.clock ?? Date.now)()).toISOString(), prev: previous?.hash ?? ZERO });
        const record = AuditRecord.parse({ ...body, hash: digest(JSON.stringify(body)) }), line = JSON.stringify(record); if (Buffer.byteLength(line) > MAX_LINE) throw new Invalid();
        db.prepare("INSERT INTO receipts(seq,workspace,line,hash) VALUES(?,?,?,?)").run(record.seq, workspace, line, record.hash);
        this.#projection(db, fd, true, false, Number.MAX_SAFE_INTEGER, performance.now() + 3000); return record;
      });
    } catch (error) { if(error instanceof Busy) throw new AuditBusy(); throw new AuditUnavailable(); }
  }
  verify(options: { maxBytes?: number; signal?: AbortSignal } = {}): AuditHealth {
    const fallback = (state: AuditHealth["state"]): AuditHealth => ({ state, entries: 0, published: 0, head: null, checked: 0, verification: "full", complete: false });
    try { return this.#locked(false, (db, fd) => this.#projection(db, fd, false, true, options.maxBytes ?? 64 * 1024 * 1024, performance.now() + 3000, options.signal)); }
    catch (e) {
      if (e instanceof Invalid) return fallback("invalid"); if (e instanceof Limited) return fallback("limited"); if (e instanceof Busy) return fallback("busy");
      if (absent(e)) { try { lstatSync(this.ledgerPath); return fallback("invalid"); } catch (missing) { if (absent(missing)) { try { lstatSync(this.path); return fallback("invalid"); } catch (log) { if (absent(log)) return fallback("absent"); } } } }
      return fallback("unavailable");
    }
  }
  page(workspace: string, input: { before?: number | undefined; limit?: number | undefined; verify?: "true"|"false" | undefined } = {}): AuditPage {
    const query = AuditQuery.parse(input); if (!/^[a-f0-9]{32}$/.test(workspace)) throw new AuditUnavailable();
    try { return this.#locked(false, (db, fd) => {
      const integrity = this.#projection(db, fd, false, query.verify === "true", 64 * 1024 * 1024, performance.now() + 3000);
      if (!integrity.complete) return { integrity, entries: [], next: null };
      const rows = db.prepare("SELECT line FROM receipts WHERE workspace=? AND seq<? ORDER BY seq DESC LIMIT ?").all(workspace, query.before ?? Number.MAX_SAFE_INTEGER, query.limit + 1) as { line: string }[];
      const entries = rows.slice(0, query.limit).map(r => AuditRecord.parse(JSON.parse(r.line)));
      if (entries.some(entry => entry.workspace !== workspace)) throw new Invalid();
      return { integrity, entries, next: rows.length > query.limit ? entries.at(-1)!.seq : null };
    }); } catch(error) {
      const checked=this.verify();
      const integrity:AuditHealth=checked.complete?{...checked,state:error instanceof Busy?"busy":"unavailable",complete:false}:checked;
      return {integrity,entries:[],next:null};
    }
  }
}
