import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BaseStore } from "../src/lock.ts";
import { snapshotFiles } from "../src/safety-files.ts";

const race = vi.hoisted(() => ({ file: "", largestRead: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) => {
    race.largestRead = Math.max(race.largestRead, length);
    if (race.file) { const file = race.file; race.file = ""; actual.appendFileSync(file, Buffer.alloc(2_097_152, 65)); }
    return actual.readSync(fd, buffer, offset, length, position);
  } };
});

it("reads at most the admitted stat size plus one byte when source grows after its descriptor check", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "safety-read-")));
  try {
    const root = path.join(dir, "source"), cache = path.join(dir, "private"); mkdirSync(root); mkdirSync(cache);
    const file = path.join(root, "SKILL.md"); writeFileSync(file, "small"); race.file = file; race.largestRead = 0;
    expect(() => snapshotFiles({ root, paths: ["SKILL.md"], roots: [dir], base: new BaseStore(cache) })).toThrow(/changed|inspection/i);
    expect(race.largestRead).toBe(6);
  } finally { race.file = ""; rmSync(dir, { recursive: true, force: true }); }
});
