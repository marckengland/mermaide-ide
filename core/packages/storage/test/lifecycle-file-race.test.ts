import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const race = vi.hoisted(() => ({ target: "", outside: "", armed: false, read: 0 }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, openSync: (...args: Parameters<typeof fs.openSync>) => {
    if (race.armed && args[0] === race.target) { race.armed = false; fs.rmSync(race.target); fs.symlinkSync(race.outside, race.target); }
    return fs.openSync(...args);
  }, readSync: (...args: any[]) => { const count = (fs.readSync as (...args: any[]) => number)(...args); race.read += count; return count; } };
});
import { fileImage } from "../src/lifecycle/restore-journal.ts";
let directory = "";
afterEach(() => { race.armed = false; if (directory) rmSync(directory, { recursive: true, force: true }); });
it.skipIf(process.platform === "win32")("does not read an outside file when a reviewed leaf becomes a symlink immediately before open", () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-leaf-race-"))); race.target = join(directory, "reviewed"); race.outside = join(directory, "outside");
  writeFileSync(race.target, "reviewed data"); writeFileSync(race.outside, "outside secret"); race.read = 0; race.armed = true;
  expect(() => fileImage(race.target)).toThrow(); expect(race.read).toBe(0);
});
