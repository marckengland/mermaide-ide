import { writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { reviewerEligibility } from "../src/index.ts";
import { fixture } from "./support.ts";

const race = vi.hoisted(() => ({ target: "", outside: "", mode: "", largestRead: 0 }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const mutate = (file: unknown) => {
    if (String(file) !== race.target) return;
    if (race.mode === "replace") { const target = race.target; race.target = ""; actual.unlinkSync(target); actual.symlinkSync(race.outside, target); }
    else if (race.mode === "grow-open") { const target = race.target; race.target = ""; actual.appendFileSync(target, Buffer.alloc(2_097_152, 65)); }
  };
  return { ...actual,
    openSync: (file: import("node:fs").PathLike, flags: string | number, mode?: import("node:fs").Mode) => { mutate(file); return actual.openSync(file, flags, mode); },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      mutate(args[0]);
      if (String(args[0]) === race.target && race.mode === "grow-read") { const target = race.target; race.target = ""; actual.appendFileSync(target, Buffer.alloc(2_097_152, 65)); }
      const content = actual.readFileSync(...args);
      if (race.mode) race.largestRead = Math.max(race.largestRead, Buffer.byteLength(content));
      return content;
    },
    readSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) => {
      race.largestRead = Math.max(race.largestRead, length);
      if (race.target && race.mode === "grow-read") { const target = race.target; race.target = ""; actual.appendFileSync(target, Buffer.alloc(2_097_152, 65)); }
      return actual.readSync(fd, buffer, offset, length, position);
    },
  };
});
const dirs: string[] = [];
afterEach(() => { race.target = ""; race.mode = ""; for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function setup() {
  const f = await fixture({ workspace: { version: 1, reviewer: { enabled: true, kinds: ["write"] } } }); dirs.push(path.dirname(f.workspace));
  const file = path.join(f.workspace, "source.txt"); writeFileSync(file, "small");
  const check = () => reviewerEligibility(f.engine, { name: "write", effect: "idempotent", args: { path: "source.txt", content: "after" }, actions: [{ kind: "write", target: "source.txt" }] });
  return { ...f, file, check };
}
it.each(["grow-open", "grow-read"])("refuses %s growth without reading beyond the original size plus one", async (mode) => {
  const f = await setup(); race.target = f.file; race.mode = mode; race.largestRead = 0;
  expect(f.check().eligible).toBe(false); expect(race.largestRead).toBeLessThanOrEqual(6);
});
it.skipIf(process.platform === "win32")("refuses replacement by a symlink at open", async () => {
  const f = await setup(); race.outside = path.join(f.home, "outside.txt"); writeFileSync(race.outside, "external content"); race.target = f.file; race.mode = "replace";
  expect(f.check().eligible).toBe(false);
});
it.each([Buffer.from([0, 255, 128, 0, 27]), Buffer.from([0xc0, 0xaf])])("refuses binary or invalid UTF-8 contents", async (bytes) => {
  const f = await setup(); writeFileSync(f.file, bytes); expect(f.check().eligible).toBe(false);
});
