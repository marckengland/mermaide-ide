import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { copyResearchRuntime } from "../src/research-render.ts";
import { tempDir, cleanup } from "./support.ts";

afterEach(cleanup);
it("copies only browser runtime files, never neighboring user documents", async () => {
  const root = tempDir("research-copy-"), source = join(root, "source"), destination = join(root, "destination"); mkdirSync(source);
  writeFileSync(join(source, "chrome-headless-shell"), "fake trusted browser binary"); writeFileSync(join(source, "icudtl.dat"), "runtime data");
  writeFileSync(join(source, "private-user-document.txt"), "must not enter browser sandbox");
  await copyResearchRuntime(join(source, "chrome-headless-shell"), destination);
  expect(readdirSync(destination).sort()).toEqual(["chrome-headless-shell", "icudtl.dat"]); expect(readFileSync(join(destination, "icudtl.dat"), "utf8")).toBe("runtime data");
});
