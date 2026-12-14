// Hunks for change review (R1.7): a line diff between a file's review base (its checkpoint, or
// what the user accepted since) and the file on disk, split into hunks with stable ids. Rejecting
// a hunk applies its reverse to the file on disk; accepting one applies it to the base.
import { createHash } from "node:crypto";

export type ChangeStatus = "added" | "deleted" | "modified";

/**
 * One reviewable change. A text hunk has its diff lines; a `whole` one stands for a change that
 * can only be kept or undone as a whole file (binary content, a symlink, a file too large to
 * diff, an empty new file), and has no lines.
 */
export interface Hunk {
  /** `h_` and 20 hex characters. Stable while the hunk's changed lines stay the same. */
  readonly id: string;
  readonly whole: boolean;
  /** Git's conventions: 1-based starts; a zero-length range starts at the line before it. */
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** The diff lines with their ` `, `+`, or `-` prefix, and `\ No newline at end of file` markers. */
  readonly lines: readonly string[];
}

export interface FileChange {
  /** Worktree-relative, forward slashes. */
  readonly path: string;
  readonly status: ChangeStatus;
  readonly binary: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly hunks: readonly Hunk[];
}

export class HunkConflictError extends Error {
  override readonly name = "HunkConflictError";
}

export const NO_NEWLINE = "\\ No newline at end of file";
const CONTEXT = 3;
/** Past this many differing lines, a file is reviewed as a whole instead of hunk by hunk. */
const MAX_EDIT_DISTANCE = 4000;
const MAX_LINES = 100_000;

const digest = (parts: readonly string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20);

/** Text split into lines, and whether its last line ends with a newline. */
interface Lines {
  readonly lines: string[];
  readonly finalNewline: boolean;
}

function toLines(text: string | null): Lines {
  if (text === null || text === "") return { lines: [], finalNewline: true };
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
    return { lines, finalNewline: true };
  }
  return { lines, finalNewline: false };
}

const fromLines = ({ lines, finalNewline }: Lines): string => (lines.length === 0 ? "" : lines.join("\n") + (finalNewline ? "\n" : ""));

/** Content git would call binary: a NUL byte in the first 8000 bytes, or text that isn't UTF-8. */
export function isBinary(data: Buffer): boolean {
  if (data.subarray(0, 8000).includes(0)) return true;
  return !Buffer.from(data.toString("utf8"), "utf8").equals(data);
}

type Op = { readonly kind: "eq" | "del" | "ins"; readonly a: number; readonly b: number };

/** Myers' O(ND) diff over lines. Null when the files differ in more than `maxD` lines. */
function myers(a: readonly string[], b: readonly string[], maxD: number): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) x = v[offset + k + 1] ?? 0;
      else x = (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
    if (found >= 0) {
      trace.push(v.slice());
      break;
    }
  }
  if (found < 0) return null;
  // Walk back through the trace to recover the edit script.
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const before = trace[d] ?? new Int32Array(0);
    const k = x - y;
    const down = k === -d || (k !== d && (before[offset + k - 1] ?? 0) < (before[offset + k + 1] ?? 0));
    const prevK = down ? k + 1 : k - 1;
    const prevX = before[offset + prevK] ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ kind: "eq", a: x, b: y });
    }
    if (down) {
      y--;
      ops.push({ kind: "ins", a: x, b: y });
    } else {
      x--;
      ops.push({ kind: "del", a: x, b: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    ops.push({ kind: "eq", a: x, b: y });
  }
  return ops.reverse();
}

/** A line as compared: the last line of a file without a final newline differs from the same text with one. */
const keys = ({ lines, finalNewline }: Lines): string[] => lines.map((line, index) => (index === lines.length - 1 && !finalNewline ? `${line}\u0000` : line));

function wholeHunk(path: string, status: ChangeStatus, before: Buffer | null, after: Buffer | null): Hunk {
  const hash = (data: Buffer | null) => (data === null ? "-" : createHash("sha256").update(data).digest("hex"));
  return { id: `h_${digest([path, status, "whole", hash(before), hash(after)])}`, whole: true, oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [] };
}

/**
 * The change from `before` to `after` (null for a file that doesn't exist), or null when they're
 * the same. `whole` forces one whole-file hunk (a symlink, a mode change).
 */
export function diffFile(path: string, before: Buffer | null, after: Buffer | null, options: { readonly whole?: boolean } = {}): FileChange | null {
  const status: ChangeStatus = before === null ? "added" : after === null ? "deleted" : "modified";
  if (before !== null && after !== null && before.equals(after) && !options.whole) return null;
  if (before === null && after === null) return null;
  const binary = (before !== null && isBinary(before)) || (after !== null && isBinary(after));
  const a = toLines(before === null ? null : before.toString("utf8"));
  const b = toLines(after === null ? null : after.toString("utf8"));
  if (binary || options.whole || (a.lines.length === 0 && b.lines.length === 0) || a.lines.length > MAX_LINES || b.lines.length > MAX_LINES) {
    return { path, status, binary, additions: 0, deletions: 0, hunks: [wholeHunk(path, status, before, after)] };
  }
  const ops = myers(keys(a), keys(b), MAX_EDIT_DISTANCE);
  if (!ops) return { path, status, binary, additions: 0, deletions: 0, hunks: [wholeHunk(path, status, before, after)] };

  // Group changes whose gap of unchanged lines is at most 2 × context into one hunk, as git does.
  const changes = ops.map((op, index) => ({ op, index })).filter(({ op }) => op.kind !== "eq");
  const groups: { first: number; last: number }[] = [];
  for (const { index } of changes) {
    const group = groups.at(-1);
    if (group && index - group.last - 1 <= 2 * CONTEXT) group.last = index;
    else groups.push({ first: index, last: index });
  }
  const hunks: Hunk[] = [];
  const seen = new Map<string, number>();
  let additions = 0;
  let deletions = 0;
  for (const group of groups) {
    const start = Math.max(0, group.first - CONTEXT);
    const end = Math.min(ops.length - 1, group.last + CONTEXT);
    const body: string[] = [];
    let oldLines = 0;
    let newLines = 0;
    const firstOp = ops[start];
    let oldBegin = firstOp ? firstOp.a : 0;
    let newBegin = firstOp ? firstOp.b : 0;
    for (let i = start; i <= end; i++) {
      const op = ops[i];
      if (!op) continue;
      if (op.kind === "eq") {
        body.push(` ${a.lines[op.a] ?? ""}`);
        oldLines++;
        newLines++;
        if (op.a === a.lines.length - 1 && !a.finalNewline) body.push(NO_NEWLINE);
      } else if (op.kind === "del") {
        body.push(`-${a.lines[op.a] ?? ""}`);
        oldLines++;
        deletions++;
        if (op.a === a.lines.length - 1 && !a.finalNewline) body.push(NO_NEWLINE);
      } else {
        body.push(`+${b.lines[op.b] ?? ""}`);
        newLines++;
        additions++;
        if (op.b === b.lines.length - 1 && !b.finalNewline) body.push(NO_NEWLINE);
      }
    }
    // A zero-length range starts at the line before it; otherwise at its first line (1-based).
    oldBegin = oldLines === 0 ? oldBegin : oldBegin + 1;
    newBegin = newLines === 0 ? newBegin : newBegin + 1;
    const changed = body.filter((line) => line.startsWith("+") || line.startsWith("-"));
    const key = digest([path, ...changed]);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    hunks.push({ id: `h_${digest([key, String(occurrence)])}`, whole: false, oldStart: oldBegin, oldLines, newStart: newBegin, newLines, lines: body });
  }
  return { path, status, binary, additions, deletions, hunks };
}

interface Sides {
  readonly before: string[];
  readonly after: string[];
  readonly beforeNoEol: boolean;
  readonly afterNoEol: boolean;
}

function sides(hunk: Hunk): Sides {
  const before: string[] = [];
  const after: string[] = [];
  let beforeNoEol = false;
  let afterNoEol = false;
  let last: string | undefined;
  for (const line of hunk.lines) {
    if (line.startsWith("\\")) {
      if (last === "-" || last === " ") beforeNoEol = true;
      if (last === "+" || last === " ") afterNoEol = true;
      continue;
    }
    const kind = line[0];
    const text = line.slice(1);
    if (kind === " " || kind === "-") before.push(text);
    if (kind === " " || kind === "+") after.push(text);
    last = kind;
  }
  return { before, after, beforeNoEol, afterNoEol };
}

/** Replace one side of each hunk with the other in `text`, bottom up. */
function apply(text: string | null, hunks: readonly Hunk[], direction: "forward" | "reverse"): string {
  const file = toLines(text);
  const lines = [...file.lines];
  let finalNewline = file.finalNewline;
  const start = (hunk: Hunk) => (direction === "reverse" ? (hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1) : hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1);
  const ordered = hunks.filter((hunk) => !hunk.whole).sort((x, y) => start(y) - start(x));
  for (const hunk of ordered) {
    const side = sides(hunk);
    const find = direction === "reverse" ? side.after : side.before;
    const put = direction === "reverse" ? side.before : side.after;
    const putNoEol = direction === "reverse" ? side.beforeNoEol : side.afterNoEol;
    const at = start(hunk);
    if (at < 0 || at + find.length > lines.length) throw new HunkConflictError("The file changed since this diff was taken");
    for (let i = 0; i < find.length; i++) if (lines[at + i] !== find[i]) throw new HunkConflictError("The file changed since this diff was taken");
    const atEnd = at + find.length === lines.length;
    lines.splice(at, find.length, ...put);
    if (atEnd) finalNewline = put.length > 0 ? !putNoEol : lines.length === 0 || finalNewline;
  }
  return fromLines({ lines, finalNewline });
}

/**
 * Undo `hunks` (text hunks of one file, from one diff) in `current`, the file's text on disk now
 * (null when it's gone). Throws HunkConflictError when the file no longer matches them.
 */
export const reverseHunks = (current: string | null, hunks: readonly Hunk[]): string => apply(current, hunks, "reverse");

/** Apply `hunks` to `base`, the review base they were diffed from (null when there was no file). */
export const applyHunks = (base: string | null, hunks: readonly Hunk[]): string => apply(base, hunks, "forward");

/** The lines of the file on disk each hunk added or changed (1-based), for gutter marks. */
export function changedLines(hunk: Hunk): number[] {
  if (hunk.whole) return [];
  const out: number[] = [];
  let line = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
  for (const text of hunk.lines) {
    if (text.startsWith("+")) out.push(line);
    if (text.startsWith("+") || text.startsWith(" ")) line++;
  }
  return out;
}
