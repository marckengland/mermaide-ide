import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
it("loads Marketplace Core modules using Node 24's source mode used by the supervisor", () => {
 for (const name of ["registry", "service", "activation", "gallery"]) {
  const url = new URL(`../../src/marketplace/${name}.ts`, import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)})`], { encoding: "utf8", timeout: 10000 });
  expect(result.stderr).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"); expect(result.status).toBe(0);
 }
});
