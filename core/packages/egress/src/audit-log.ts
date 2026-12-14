// Reading the egress audit log (R24.2) for the Privacy page's network activity view.
//
// `egress.jsonl` only grows (one line per request, appended when it finishes), so it's read
// backwards from the end in fixed-size chunks: a page of the newest matching records never
// loads the whole file, and each call reads at most `maxScanBytes`. A page's cursor is the byte
// offset where the next (older) page starts, which stays valid while the file is appended to.
//
// Lines that aren't a record (a torn write, a hand edit) are counted and skipped. A trailing
// line without its newline is a write in progress and is left for the next read.
//
// Not done: rotation and retention. design.md sets none for the audit log (R52's retention list
// doesn't name it), so the file grows until the Storage page (R52) manages it; the reader's
// scan caps keep a large file cheap to page through.
// SPDX-License-Identifier: Apache-2.0
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { EgressPurpose, EgressRecord } from "./egress.ts";

export type EgressOutcome = EgressRecord["outcome"];
const OUTCOMES: readonly EgressOutcome[] = ["ok", "blocked", "error", "aborted"];

export interface EgressLogFilter {
  /** Inclusive, epoch ms. */
  readonly from?: number;
  /** Exclusive, epoch ms. */
  readonly to?: number;
  /** `api.openai.com` or `localhost:11434`; without a port it matches the host on any port. Case-insensitive. */
  readonly host?: string;
  /** Exact (`mcp:github`), or a family without the colon (`mcp` matches every `mcp:*`). */
  readonly purpose?: string;
  readonly session?: string;
  readonly outcome?: EgressOutcome;
}

export interface EgressSummaryRow {
  readonly host: string;
  readonly purpose: string;
  readonly requests: number;
  readonly blocked: number;
  /** Errors and aborts. */
  readonly failed: number;
  readonly bytesIn: number;
  readonly bytesOut: number;
  readonly lastAt: string;
}

export interface EgressLogPage {
  /** Newest first. */
  readonly records: EgressRecord[];
  /** Where the next, older page starts; null at the start of the log. */
  readonly nextCursor: number | null;
  /** Lines in the scanned range that weren't a record. */
  readonly malformed: number;
  readonly logBytes: number;
  readonly scannedBytes: number;
  /** Per host and purpose over the whole filter (not only this page), most recent first; null when not asked for. */
  readonly summary: EgressSummaryRow[] | null;
  /** False when the summary stopped at its scan cap or row cap before covering the whole filter. */
  readonly summaryComplete: boolean;
}

export interface ReadEgressLogOptions {
  readonly filter?: EgressLogFilter;
  readonly limit: number;
  /** A previous page's `nextCursor`; omitted for the newest page. */
  readonly cursor?: number;
  readonly summary?: boolean;
  /** Most bytes one page reads (default 16 MiB). */
  readonly maxScanBytes?: number;
  /** Most bytes the summary reads, from the end of the log (default 64 MiB). */
  readonly summaryScanBytes?: number;
}

const CHUNK_BYTES = 64 * 1024;
/** A line longer than this can't be a record; it's skipped as malformed without being buffered. */
const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_SCAN_BYTES = 16 * 1024 * 1024;
const DEFAULT_SUMMARY_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_SUMMARY_ROWS = 1000;
/**
 * Records are appended in the order requests finish, so once the scan passes records older
 * than `from` by this much, nothing older can match (the margin covers small clock steps).
 */
const ORDER_SLACK_MS = 5 * 60_000;

type Line = { readonly kind: "line"; readonly text: string; readonly start: number } | { readonly kind: "oversized"; readonly start: number };

/** Lines ending before `end`, newest first, with their start offsets. Reads `CHUNK_BYTES` at a time. */
function* linesBackward(fd: number, end: number, skipPartialTail: boolean): Generator<Line> {
  let position = end;
  let carry = Buffer.alloc(0);
  let oversized = false;
  let tail = skipPartialTail;
  while (position > 0) {
    const size = Math.min(CHUNK_BYTES, position);
    position -= size;
    const chunk = Buffer.allocUnsafe(size);
    readSync(fd, chunk, 0, size, position);
    const buffer = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
    let lineEnd = buffer.length;
    for (let index = buffer.lastIndexOf(0x0a, lineEnd - 1); index >= 0; index = index === 0 ? -1 : buffer.lastIndexOf(0x0a, index - 1)) {
      const start = position + index + 1;
      if (tail) {
        // Whatever follows the last newline is a write still in progress.
        tail = false;
      } else if (oversized) {
        oversized = false;
        yield { kind: "oversized", start };
      } else if (index + 1 < lineEnd) {
        yield { kind: "line", text: buffer.toString("utf8", index + 1, lineEnd), start };
      }
      lineEnd = index;
    }
    carry = buffer.subarray(0, lineEnd);
    if (carry.length > MAX_LINE_BYTES) {
      if (!tail) oversized = true;
      carry = Buffer.alloc(0);
    }
  }
  if (tail) return;
  if (oversized) yield { kind: "oversized", start: 0 };
  else if (carry.length > 0) yield { kind: "line", text: carry.toString("utf8"), start: 0 };
}

const PLAIN_PURPOSES: readonly string[] = ["catalog", "registry", "web", "update", "test", "crew"] satisfies readonly EgressPurpose[];
export function isEgressPurpose(value: string): value is EgressPurpose {
  return PLAIN_PURPOSES.includes(value) || /^(model|mcp|sandbox):.+$/.test(value);
}
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isOutcome = (value: unknown): value is EgressOutcome => OUTCOMES.some((outcome) => outcome === value);

/** One line as a record, or undefined when it isn't one. */
export function parseEgressRecord(text: string): EgressRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const at = "at" in value ? value.at : undefined;
  const host = "host" in value ? value.host : undefined;
  const method = "method" in value ? value.method : undefined;
  const purpose = "purpose" in value ? value.purpose : undefined;
  const sessionId = "sessionId" in value ? value.sessionId : null;
  const status = "status" in value ? value.status : null;
  const bytesOut = "bytesOut" in value ? value.bytesOut : undefined;
  const bytesIn = "bytesIn" in value ? value.bytesIn : undefined;
  const durationMs = "durationMs" in value ? value.durationMs : undefined;
  const outcome = "outcome" in value ? value.outcome : undefined;
  const error = "error" in value ? value.error : undefined;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return undefined;
  if (typeof host !== "string" || typeof method !== "string" || typeof purpose !== "string" || !isEgressPurpose(purpose)) return undefined;
  if (sessionId !== null && typeof sessionId !== "string") return undefined;
  if (status !== null && (typeof status !== "number" || !Number.isInteger(status))) return undefined;
  if (!isCount(bytesOut) || !isCount(bytesIn) || !isCount(durationMs) || !isOutcome(outcome)) return undefined;
  if (error !== undefined && typeof error !== "string") return undefined;
  return {
    at,
    host,
    method,
    purpose,
    sessionId,
    status,
    bytesOut,
    bytesIn,
    durationMs,
    outcome,
    ...(error === undefined ? {} : { error }),
  };
}

/** Whether a record passes the filter (not counting the time range's early stop). */
export function matchesEgressFilter(record: EgressRecord, filter: EgressLogFilter): boolean {
  const at = Date.parse(record.at);
  if (filter.from !== undefined && at < filter.from) return false;
  if (filter.to !== undefined && at >= filter.to) return false;
  if (filter.outcome !== undefined && record.outcome !== filter.outcome) return false;
  if (filter.session !== undefined && record.sessionId !== filter.session) return false;
  if (filter.purpose !== undefined && record.purpose !== filter.purpose && !(!filter.purpose.includes(":") && record.purpose.startsWith(`${filter.purpose}:`))) return false;
  if (filter.host !== undefined) {
    const wanted = filter.host.toLowerCase();
    const host = record.host.toLowerCase();
    if (host !== wanted && hostWithoutPort(host) !== wanted) return false;
  }
  return true;
}

function hostWithoutPort(host: string): string {
  if (host.startsWith("[")) return host.slice(1, host.indexOf("]"));
  const colon = host.lastIndexOf(":");
  return colon > 0 && host.indexOf(":") === colon ? host.slice(0, colon) : host;
}

interface Scan {
  /** Take a matching record; false stops the scan before it (the record isn't taken). */
  readonly visit: (record: EgressRecord) => boolean;
  readonly end: number;
  readonly budget: number;
  readonly filter: EgressLogFilter;
  readonly skipPartialTail: boolean;
}

/**
 * Walk records backwards until `visit` returns false, the budget runs out, or the time range is
 * passed. `stoppedAt` is the offset everything after which was handled (null when the scan
 * reached the start of the log or passed `from`), so a later scan can pick up there.
 */
function scan(fd: number, options: Scan): { readonly malformed: number; readonly scanned: number; readonly stoppedAt: number | null } {
  let malformed = 0;
  let handledFrom = options.end;
  const floor = options.filter.from === undefined ? undefined : options.filter.from - ORDER_SLACK_MS;
  for (const line of linesBackward(fd, options.end, options.skipPartialTail)) {
    // At least one line per call, so paging always moves on.
    if (handledFrom < options.end && options.end - line.start > options.budget) return { malformed, scanned: options.end - handledFrom, stoppedAt: handledFrom };
    const record = line.kind === "line" ? parseEgressRecord(line.text) : undefined;
    if (!record) {
      if (line.kind === "oversized" || line.text.trim() !== "") malformed += 1;
    } else if (floor !== undefined && Date.parse(record.at) < floor) {
      return { malformed, scanned: options.end - line.start, stoppedAt: null };
    } else if (matchesEgressFilter(record, options.filter) && !options.visit(record)) {
      return { malformed, scanned: options.end - handledFrom, stoppedAt: handledFrom };
    }
    handledFrom = line.start;
  }
  return { malformed, scanned: options.end - handledFrom, stoppedAt: null };
}

/**
 * A page of the audit log, newest first, with an optional summary per host and purpose over the
 * whole filter. A missing log reads as empty.
 */
export function readEgressLog(path: string, options: ReadEgressLogOptions): EgressLogPage {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { records: [], nextCursor: null, malformed: 0, logBytes: 0, scannedBytes: 0, summary: options.summary ? [] : null, summaryComplete: true };
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const filter = options.filter ?? {};
    // A cursor past the end means the log was replaced; start over from its end.
    const fromEnd = options.cursor === undefined || options.cursor > size;
    const end = fromEnd ? size : (options.cursor ?? size);
    const records: EgressRecord[] = [];
    const page = scan(fd, {
      end,
      budget: options.maxScanBytes ?? DEFAULT_SCAN_BYTES,
      filter,
      skipPartialTail: fromEnd,
      visit: (record) => {
        if (records.length === options.limit) return false;
        records.push(record);
        return true;
      },
    });
    // Stopped early (a full page or the budget): the next page starts where this one stopped.
    const nextCursor = page.stoppedAt === null || page.stoppedAt === 0 ? null : page.stoppedAt;
    let summary: EgressSummaryRow[] | null = null;
    let summaryComplete = true;
    if (options.summary) {
      const rows = new Map<string, { host: string; purpose: string; requests: number; blocked: number; failed: number; bytesIn: number; bytesOut: number; lastAt: string }>();
      let capped = false;
      const result = scan(fd, {
        end: size,
        budget: options.summaryScanBytes ?? DEFAULT_SUMMARY_SCAN_BYTES,
        filter,
        skipPartialTail: true,
        visit: (record) => {
          const key = `${record.host}\u0000${record.purpose}`;
          let row = rows.get(key);
          if (!row) {
            if (rows.size === MAX_SUMMARY_ROWS) {
              capped = true;
              return true;
            }
            row = { host: record.host, purpose: record.purpose, requests: 0, blocked: 0, failed: 0, bytesIn: 0, bytesOut: 0, lastAt: record.at };
            rows.set(key, row);
          }
          row.requests += 1;
          if (record.outcome === "blocked") row.blocked += 1;
          if (record.outcome === "error" || record.outcome === "aborted") row.failed += 1;
          row.bytesIn += record.bytesIn;
          row.bytesOut += record.bytesOut;
          if (record.at > row.lastAt) row.lastAt = record.at;
          return true;
        },
      });
      summaryComplete = result.stoppedAt === null && !capped;
      summary = [...rows.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.requests - a.requests);
    }
    return { records, nextCursor, malformed: page.malformed, logBytes: size, scannedBytes: page.scanned, summary, summaryComplete };
  } finally {
    closeSync(fd);
  }
}
