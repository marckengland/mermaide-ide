import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("builds the actual production Core with Ink's optional developer tools excluded", () => {
  const script = fileURLToPath(new URL("../../../build.mjs", import.meta.url));
  const built = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000, env: { ...process.env, DEV: "true" }, maxBuffer: 256 * 1024 });
  expect(built.status, built.stderr).toBe(0);
  const bundle = fileURLToPath(new URL("../../../dist/mermaide.mjs", import.meta.url)); expect(readFileSync(bundle, "utf8").includes("react-devtools-core")).toBe(false);
  const notices = readFileSync(bundle + ".LEGAL.txt", "utf8");
  for (const license of ["../../../../node_modules/ink/license", "../../../../node_modules/react/LICENSE"]) expect(notices.includes(readFileSync(fileURLToPath(new URL(license, import.meta.url)), "utf8"))).toBe(true);
  const version = spawnSync(process.execPath, [bundle, "--version"], { encoding: "utf8", timeout: 5000, env: { ...process.env, DEV: "true" } });
  expect(version.status, version.stderr).toBe(0); expect(version.stdout).toMatch(/^\d+\.\d+\.\d+/); expect(version.stderr).not.toContain("react-devtools");
}, 40_000);
