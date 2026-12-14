// Task 4.9: reading the egress audit log for the Privacy page — filters, cursor pages, the
// per-host summary, large files read from the end, scan caps, and lines that aren't records.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchesEgressFilter, parseEgressRecord, readEgressLog, type EgressRecord } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function logFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-audit-"));
  dirs.push(dir);
  return join(dir, "egress.jsonl");
}
const T0 = Date.parse("2026-10-01T00:00:00.000Z");
function record(index: number, overrides: Partial<EgressRecord> = {}): EgressRecord {
  return {
    at: new Date(T0 + index * 1000).toISOString(),
    host: "api.anthropic.com",
    method: "POST",
    purpose: "model:anthropic",
    sessionId: "ses_a",
    status: 200,
    bytesOut: 100,
    bytesIn: 1000,
    durationMs: 50,
    outcome: "ok",
    ...overrides,
  };
}
const lines = (records: readonly EgressRecord[]) => records.map((entry) => `${JSON.stringify(entry)}\n`).join("");
/** Every record, page by page, following nextCursor. */
function allPages(path: string, options: Omit<Parameters<typeof readEgressLog>[1], "cursor">): { records: EgressRecord[]; pages: number } {
  const records: EgressRecord[] = [];
  let cursor: number | undefined;
  let pages = 0;
  for (;;) {
    const page = readEgressLog(path, { ...options, ...(cursor === undefined ? {} : { cursor }) });
    pages += 1;
    records.push(...page.records);
    if (page.nextCursor === null) return { records, pages };
    expect(page.nextCursor).toBeLessThan(cursor ?? Number.POSITIVE_INFINITY);
    cursor = page.nextCursor;
  }
}

describe("readEgressLog", () => {
  it("reads an empty page for a missing log", () => {
    expect(readEgressLog(logFile(), { limit: 10, summary: true })).toEqual({ records: [], nextCursor: null, malformed: 0, logBytes: 0, scannedBytes: 0, summary: [], summaryComplete: true });
  });

  it("pages newest first with cursors, without gaps or repeats", () => {
    const path = logFile();
    const written = Array.from({ length: 23 }, (_, index) => record(index, { sessionId: `ses_${index}` }));
    writeFileSync(path, lines(written));
    const first = readEgressLog(path, { limit: 10 });
    expect(first.records.map((entry) => entry.sessionId)).toEqual(written.slice(13).reverse().map((entry) => entry.sessionId));
    expect(first.nextCursor).not.toBeNull();
    const { records, pages } = allPages(path, { limit: 10 });
    expect(pages).toBe(3);
    expect(records).toEqual([...written].reverse());
    // Appending doesn't move an earlier page's cursor: the next page is still the older records.
    appendFileSync(path, lines([record(100)]));
    const second = readEgressLog(path, { limit: 10, cursor: first.nextCursor ?? 0 });
    expect(second.records.map((entry) => entry.sessionId)).toEqual(written.slice(3, 13).reverse().map((entry) => entry.sessionId));
  });

  it("filters by time range, host (with or without port), purpose family, session, and outcome", () => {
    const path = logFile();
    writeFileSync(
      path,
      lines([
        record(0),
        record(1, { host: "localhost:11434", purpose: "model:ollama", sessionId: null }),
        record(2, { host: "api.github.com", purpose: "mcp:github", outcome: "blocked", status: null, bytesIn: 0 }),
        record(3, { host: "registry.npmjs.org:443", purpose: "sandbox:shell", method: "CONNECT", sessionId: "ses_b" }),
        record(4, { host: "API.Anthropic.com", outcome: "error", status: null }),
        record(5, { purpose: "catalog", host: "catalog.mermaide.dev", sessionId: null }),
      ]),
    );
    const pick = (filter: Parameters<typeof readEgressLog>[1]["filter"]) => readEgressLog(path, { limit: 50, ...(filter ? { filter } : {}) }).records.map((entry) => Date.parse(entry.at) - T0);
    expect(pick(undefined)).toEqual([5000, 4000, 3000, 2000, 1000, 0]);
    expect(pick({ from: T0 + 1000, to: T0 + 4000 })).toEqual([3000, 2000, 1000]);
    expect(pick({ host: "localhost" })).toEqual([1000]);
    expect(pick({ host: "localhost:11434" })).toEqual([1000]);
    expect(pick({ host: "registry.npmjs.org" })).toEqual([3000]);
    expect(pick({ host: "api.anthropic.com" })).toEqual([4000, 0]);
    expect(pick({ purpose: "model" })).toEqual([4000, 1000, 0]);
    expect(pick({ purpose: "model:ollama" })).toEqual([1000]);
    expect(pick({ purpose: "mcp" })).toEqual([2000]);
    expect(pick({ purpose: "catalog" })).toEqual([5000]);
    expect(pick({ purpose: "mod" })).toEqual([]);
    expect(pick({ session: "ses_b" })).toEqual([3000]);
    expect(pick({ outcome: "blocked" })).toEqual([2000]);
    expect(pick({ outcome: "error", host: "api.anthropic.com" })).toEqual([4000]);
    expect(matchesEgressFilter(record(0), {})).toBe(true);
  });

  it("summarizes per host and purpose over the whole filter, not just the page", () => {
    const path = logFile();
    writeFileSync(
      path,
      lines([
        record(0),
        record(1, { outcome: "blocked", bytesIn: 0, bytesOut: 0 }),
        record(2, { host: "api.github.com", purpose: "mcp:github", bytesIn: 7, bytesOut: 3 }),
        record(3, { outcome: "aborted" }),
        record(4, { host: "api.github.com", purpose: "web" }),
      ]),
    );
    const page = readEgressLog(path, { limit: 1, summary: true });
    expect(page.records).toHaveLength(1);
    expect(page.summaryComplete).toBe(true);
    expect(page.summary).toEqual([
      { host: "api.github.com", purpose: "web", requests: 1, blocked: 0, failed: 0, bytesIn: 1000, bytesOut: 100, lastAt: record(4).at },
      { host: "api.anthropic.com", purpose: "model:anthropic", requests: 3, blocked: 1, failed: 1, bytesIn: 2000, bytesOut: 200, lastAt: record(3).at },
      { host: "api.github.com", purpose: "mcp:github", requests: 1, blocked: 0, failed: 0, bytesIn: 7, bytesOut: 3, lastAt: record(2).at },
    ]);
    expect(readEgressLog(path, { limit: 1, summary: true, filter: { purpose: "mcp" } }).summary).toEqual([expect.objectContaining({ purpose: "mcp:github", requests: 1 })]);
    expect(readEgressLog(path, { limit: 1 }).summary).toBeNull();
  });

  it("skips and counts lines that aren't records, and leaves a partial last line for later", () => {
    const path = logFile();
    const huge = `{"at":"${"x".repeat(1024 * 1024 + 10)}"}`;
    writeFileSync(
      path,
      [
        JSON.stringify(record(0)),
        "not json",
        "",
        JSON.stringify({ ...record(1), outcome: "maybe" }),
        JSON.stringify({ ...record(2), bytesIn: -1 }),
        JSON.stringify({ ...record(3), purpose: "exfiltrate" }),
        JSON.stringify({ ...record(4), at: "yesterday" }),
        "[1,2,3]",
        huge,
        JSON.stringify(record(5)),
      ].join("\n") + `\n${JSON.stringify(record(6)).slice(0, 40)}`,
    );
    const page = readEgressLog(path, { limit: 50, summary: true });
    expect(page.records.map((entry) => entry.at)).toEqual([record(5).at, record(0).at]);
    expect(page.malformed).toBe(7);
    expect(page.nextCursor).toBeNull();
    expect(page.summary).toEqual([expect.objectContaining({ requests: 2 })]);
    // Once the write finishes, the line is read.
    appendFileSync(path, `${JSON.stringify(record(6)).slice(40)}\n`);
    expect(readEgressLog(path, { limit: 1 }).records).toEqual([record(6)]);
    expect(parseEgressRecord(JSON.stringify({ ...record(7), error: "ECONNRESET" }))).toEqual({ ...record(7), error: "ECONNRESET" });
    expect(parseEgressRecord(JSON.stringify({ ...record(7), status: 1.5 }))).toBeUndefined();
  });

  it("reads the newest page of a large log from its end, and caps each scan", () => {
    const path = logFile();
    const count = 120_000;
    // About 25 MB: the host varies so the summary has many rows, and one session is rare.
    const text = Array.from({ length: count }, (_, index) => JSON.stringify(record(index, { host: `h${index % 50}.example.com`, sessionId: index % 40_000 === 7 ? "ses_rare" : "ses_a" }))).join("\n") + "\n";
    writeFileSync(path, text);
    const newest = readEgressLog(path, { limit: 20 });
    expect(newest.records.map((entry) => Date.parse(entry.at) - T0)).toEqual(Array.from({ length: 20 }, (_, index) => (count - 1 - index) * 1000));
    expect(newest.logBytes).toBe(Buffer.byteLength(text));
    expect(newest.scannedBytes).toBeLessThan(64 * 1024);
    // A time range stops the scan once it's past `from` (with the ordering slack).
    const recent = readEgressLog(path, { limit: 500, filter: { from: T0 + (count - 600) * 1000 } });
    expect(recent.records).toHaveLength(500);
    const tail = readEgressLog(path, { limit: 500, cursor: recent.nextCursor ?? 0, filter: { from: T0 + (count - 600) * 1000 } });
    expect(tail.records).toHaveLength(100);
    expect(tail.nextCursor).toBeNull();
    expect(tail.scannedBytes).toBeLessThan(Buffer.byteLength(text) / 10);
    // A rare match: each page reads at most maxScanBytes and hands back where to go on.
    const { records, pages } = allPages(path, { limit: 10, filter: { session: "ses_rare" }, maxScanBytes: 4 * 1024 * 1024 });
    expect(records.map((entry) => Date.parse(entry.at) - T0)).toEqual([80_007_000, 40_007_000, 7000]);
    expect(pages).toBeGreaterThanOrEqual(6);
    // The summary reads at most summaryScanBytes from the end, and says so.
    const capped = readEgressLog(path, { limit: 1, summary: true, summaryScanBytes: 1024 * 1024 });
    expect(capped.summaryComplete).toBe(false);
    expect(capped.summary?.reduce((sum, row) => sum + row.requests, 0)).toBeLessThan(count);
    const whole = readEgressLog(path, { limit: 1, summary: true });
    expect(whole.summaryComplete).toBe(true);
    expect(whole.summary).toHaveLength(50);
    expect(whole.summary?.reduce((sum, row) => sum + row.requests, 0)).toBe(count);
    // Writes and scans ~25 MB: over 5 s on the Windows runner.
  }, 60_000);

  it("starts over from the end when a cursor points past a replaced log", () => {
    const path = logFile();
    writeFileSync(path, lines([record(0), record(1)]));
    expect(readEgressLog(path, { limit: 5, cursor: 10_000_000 }).records).toEqual([record(1), record(0)]);
  });
});
it("retains Crew as an auditable metadata-only purpose",()=>{const path=logFile(),entry=record(0,{purpose:"crew",host:"localhost:5476",sessionId:null});writeFileSync(path,lines([entry]));expect(readEgressLog(path,{limit:10,filter:{purpose:"crew"}}).records).toEqual([entry]);});
