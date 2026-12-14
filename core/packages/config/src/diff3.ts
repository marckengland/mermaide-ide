// The three-way diff Two-way sync shows for a conflict (design: "Modes"): base (the content both
// sides had at the last sync, kept by its lock.json hash), ours (`.mermaide/`), and theirs (the
// other tool's folder). Line based. Regions only one side changed merge cleanly; regions both
// changed differently are conflicts. Without a base (the files never synced, or the base copy is
// gone), every difference is a conflict.

export type Diff3Chunk =
  | { readonly kind: "same"; readonly lines: string[] }
  /** Only one side changed this region; its lines are the merge. */
  | { readonly kind: "ours" | "theirs"; readonly base: string[]; readonly lines: string[] }
  /** Both sides made the same change. */
  | { readonly kind: "both"; readonly base: string[]; readonly lines: string[] }
  | { readonly kind: "conflict"; readonly base: string[]; readonly ours: string[]; readonly theirs: string[] };

export interface ThreeWayDiff {
  readonly baseKnown: boolean;
  readonly chunks: Diff3Chunk[];
  readonly conflicts: number;
  /** The merge when there are no conflicts; otherwise undefined. */
  readonly merged?: string;
}

/** Above this many line pairs, the middle of a diff isn't aligned: it's one changed block. */
const MAX_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  // A final newline ends the last line rather than starting an empty one.
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface Hunk {
  /** Start and length in the base. */
  readonly o: number;
  readonly oLength: number;
  /** Start and length in the side. */
  readonly x: number;
  readonly xLength: number;
}

/** Matching line pairs (base index, side index) of a longest common subsequence. */
function matches(a: readonly string[], b: readonly string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0 && (n + 1) * (m + 1) <= MAX_CELLS) {
    // Suffix LCS lengths, then a forward walk.
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        pairs.push([start + i, start + j]);
        i++;
        j++;
      } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) i++;
      else j++;
    }
  }
  for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

/** The changed runs between the base and a side. */
function hunks(base: readonly string[], side: readonly string[]): Hunk[] {
  const result: Hunk[] = [];
  let o = 0;
  let x = 0;
  for (const [mo, mx] of [...matches(base, side), [base.length, side.length] as [number, number]]) {
    if (mo > o || mx > x) result.push({ o, oLength: mo - o, x, xLength: mx - x });
    o = mo + 1;
    x = mx + 1;
  }
  return result;
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((line, index) => line === b[index]);

/** The longest common subsequence's lines: a stand-in base when the real one is unknown. */
function commonLines(a: readonly string[], b: readonly string[]): string[] {
  return matches(a, b).map(([i]) => a[i] ?? "");
}

export function threeWayDiff(input: { readonly base: string | null; readonly ours: string; readonly theirs: string }): ThreeWayDiff {
  const ours = splitLines(input.ours);
  const theirs = splitLines(input.theirs);
  const baseKnown = input.base !== null;
  const base = input.base === null ? commonLines(ours, theirs) : splitLines(input.base);
  const tagged = [...hunks(base, ours).map((hunk) => ({ ...hunk, side: "ours" as const })), ...hunks(base, theirs).map((hunk) => ({ ...hunk, side: "theirs" as const }))].sort((a, b) => a.o - b.o || (a.side < b.side ? -1 : 1));
  const chunks: Diff3Chunk[] = [];
  /** How far each side's line numbers are ahead of the base's, before the current region. */
  const offset = { ours: 0, theirs: 0 };
  let cursor = 0;
  let index = 0;
  const pushSame = (end: number) => {
    if (end > cursor) chunks.push({ kind: "same", lines: base.slice(cursor, end) });
  };
  while (index < tagged.length) {
    const first = tagged[index];
    if (!first) break;
    const start = first.o;
    let end = first.o + first.oLength;
    const region = [first];
    index++;
    for (let next = tagged[index]; next && next.o <= end; next = tagged[index]) {
      end = Math.max(end, next.o + next.oLength);
      region.push(next);
      index++;
    }
    pushSame(start);
    const range = (side: "ours" | "theirs", lines: readonly string[]) => {
      const before = offset[side];
      const growth = region.filter((hunk) => hunk.side === side).reduce((sum, hunk) => sum + hunk.xLength - hunk.oLength, 0);
      offset[side] = before + growth;
      return lines.slice(start + before, end + before + growth);
    };
    const oursLines = range("ours", ours);
    const theirsLines = range("theirs", theirs);
    const baseLines = base.slice(start, end);
    const sides = new Set(region.map((hunk) => hunk.side));
    if (sides.size === 1 && baseKnown) chunks.push({ kind: sides.has("ours") ? "ours" : "theirs", base: baseLines, lines: sides.has("ours") ? oursLines : theirsLines });
    else if (sameLines(oursLines, theirsLines)) chunks.push({ kind: "both", base: baseLines, lines: oursLines });
    else chunks.push({ kind: "conflict", base: baseLines, ours: oursLines, theirs: theirsLines });
    cursor = end;
  }
  pushSame(base.length);
  const conflicts = chunks.filter((chunk) => chunk.kind === "conflict").length;
  if (conflicts > 0) return { baseKnown, chunks, conflicts };
  const lines = chunks.flatMap((chunk) => (chunk.kind === "conflict" ? [] : chunk.lines));
  // The merge ends with a newline when either side does.
  const newline = input.ours.endsWith("\n") || input.theirs.endsWith("\n");
  return { baseKnown, chunks, conflicts, merged: lines.length === 0 ? "" : lines.join("\n") + (newline ? "\n" : "") };
}
