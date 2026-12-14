// Hunk review (R1.7): the line diff, stable hunk ids, undoing a hunk on disk, and accepting one
// into the review base.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyHunks, changedLines, diffFile, HunkConflictError, reverseHunks, type FileChange } from "../src/index.ts";

const buf = (text: string | null) => (text === null ? null : Buffer.from(text, "utf8"));
const diff = (before: string | null, after: string | null): FileChange | null => diffFile("f.txt", buf(before), buf(after));
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const textHunks = (change: FileChange | null) => change?.hunks.filter((hunk) => !hunk.whole) ?? [];

let scratch = "";
beforeAll(async () => {
  scratch = await fs.mkdtemp(path.join(tmpdir(), "mermaide-hunks-"));
});
afterAll(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

/** Git's own hunk headers for the same change, to check the positions follow its conventions. */
async function gitHeaders(before: string, after: string): Promise<string[]> {
  await fs.writeFile(path.join(scratch, "a"), before);
  await fs.writeFile(path.join(scratch, "b"), after);
  let out = "";
  try {
    execFileSync("git", ["diff", "--no-index", "--no-ext-diff", "--diff-algorithm=myers", "-U3", "a", "b"], { cwd: scratch, encoding: "utf8" });
  } catch (error) {
    out = error instanceof Error && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
  }
  return out.split("\n").filter((line) => line.startsWith("@@")).map((line) => line.replace(/ @@.*$/, " @@"));
}
const header = (hunk: FileChange["hunks"][number]) => `@@ -${hunk.oldStart}${hunk.oldLines === 1 ? "" : `,${hunk.oldLines}`} +${hunk.newStart}${hunk.newLines === 1 ? "" : `,${hunk.newLines}`} @@`;

describe("hunks", () => {
  it("splits distant edits into separate hunks, and undoes one without touching the other", () => {
    const before = numbered(30);
    const after = before.replace("line 2\n", "line 2 changed\n").replace("line 25\n", "line 25 changed\nline 25b\n");
    const change = diff(before, after);
    expect(change).toMatchObject({ status: "modified", additions: 3, deletions: 2 });
    const [first, second] = textHunks(change);
    if (!first || !second) throw new Error("expected two hunks");
    expect(changedLines(first)).toEqual([2]);
    expect(changedLines(second)).toEqual([25, 26]);
    const undone = reverseHunks(after, [second]);
    expect(undone).toBe(before.replace("line 2\n", "line 2 changed\n"));
    // The other hunk keeps its id after the first one is undone.
    expect(textHunks(diff(before, undone)).map((hunk) => hunk.id)).toEqual([first.id]);
  });

  it("uses git's hunk positions", async () => {
    const cases: [string, string][] = [
      [numbered(20), numbered(20).replace("line 10\n", "")],
      [numbered(20), `new first\n${numbered(20)}`],
      [numbered(20), `${numbered(20)}new last\n`],
      ["a\nb", "a\nb\n"],
      ["", "x\n"],
      [numbered(12), numbered(12).replace("line 1\n", "one\n").replace("line 12\n", "twelve\n")],
    ];
    for (const [before, after] of cases) expect(textHunks(diff(before, after)).map(header)).toEqual(await gitHeaders(before, after));
  });

  it("accepting a hunk moves it into the base, so only the other one is left", () => {
    const before = numbered(30);
    const after = before.replace("line 2\n", "two\n").replace("line 28\n", "twenty-eight\n");
    const [first, second] = textHunks(diff(before, after));
    if (!first || !second) throw new Error("expected two hunks");
    const base = applyHunks(before, [first]);
    expect(textHunks(diff(base, after)).map((hunk) => hunk.id)).toEqual([second.id]);
    expect(applyHunks(before, [first, second])).toBe(after);
  });

  it("undoes a new file's hunk to nothing, and brings a deleted file back", () => {
    const added = diff(null, "hello\nworld\n");
    expect(added?.status).toBe("added");
    expect(reverseHunks("hello\nworld\n", textHunks(added))).toBe("");
    const deleted = diff("keep\nthis", null);
    expect(deleted?.status).toBe("deleted");
    expect(reverseHunks(null, textHunks(deleted))).toBe("keep\nthis");
    expect(applyHunks(null, textHunks(added))).toBe("hello\nworld\n");
  });

  it("keeps a missing final newline, CRLF line endings, and unicode", () => {
    const before = "α\r\nβ\r\nγ";
    const after = "α\r\nβ changed\r\nγ\r\n";
    expect(reverseHunks(after, textHunks(diff(before, after)))).toBe(before);
    expect(applyHunks(before, textHunks(diff(before, after)))).toBe(after);
  });

  it("refuses to undo a hunk when the file changed since the diff", () => {
    const change = diff(numbered(5), numbered(5).replace("line 3", "line three"));
    expect(() => reverseHunks(numbered(5).replace("line 3", "line THREE"), textHunks(change))).toThrow(HunkConflictError);
  });

  it("reviews binary files and empty new files as a whole file", () => {
    const binary = diffFile("image.bin", null, Buffer.from([0, 1, 2]));
    expect(binary).toMatchObject({ binary: true, status: "added" });
    expect(binary?.hunks).toHaveLength(1);
    expect(binary?.hunks[0]?.whole).toBe(true);
    expect(diffFile("empty.txt", null, Buffer.alloc(0))?.hunks[0]?.whole).toBe(true);
    expect(diffFile("same.txt", buf("x"), buf("x"))).toBeNull();
    expect(diffFile("link", buf("target"), buf("target"), { whole: true })?.hunks[0]?.whole).toBe(true);
  });

  it("property: undoing every hunk gives back the base, accepting every hunk gives the file, and undoing one leaves the others", () => {
    const line = fc.constantFrom("alpha", "beta", "gamma", "delta", "", "  indented", "x = 1;", "ünïcode", "a\r");
    const text = fc.tuple(fc.array(line, { maxLength: 40 }), fc.boolean()).map(([lines, eol]) => (lines.length === 0 ? "" : lines.join("\n") + (eol ? "\n" : "")));
    fc.assert(
      fc.property(text, text, (before, after) => {
        const change = diff(before, after);
        if (before === after) {
          expect(change).toBeNull();
          return;
        }
        const hunks = textHunks(change);
        if (hunks.length === 0) return;
        expect(reverseHunks(after, hunks)).toBe(before);
        expect(applyHunks(before, hunks)).toBe(after);
        const [one, ...rest] = hunks;
        if (!one) return;
        const partial = reverseHunks(after, [one]);
        const left = textHunks(diff(before, partial));
        // Undoing one hunk never touches another's changed lines.
        expect(left.flatMap((hunk) => hunk.lines.filter((l) => l[0] === "+" || l[0] === "-"))).toEqual(rest.flatMap((hunk) => hunk.lines.filter((l) => l[0] === "+" || l[0] === "-")));
        // Hunks with the same changed lines are told apart by their order, so their ids shift when one goes.
        const changes = hunks.map((hunk) => hunk.lines.filter((l) => l[0] === "+" || l[0] === "-").join("\n"));
        if (new Set(changes).size === changes.length && left.length === rest.length) expect(left.map((hunk) => hunk.id)).toEqual(rest.map((hunk) => hunk.id));
      }),
      { numRuns: 500 },
    );
  });
});
