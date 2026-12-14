import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { checkPorted, parsePortedTable, PORTED_SOURCE, portedPath, readPortedHeader } from "../check-ported.mjs";

const header = (license = "MIT") => `// Copyright (c) 2025 opencode\n// SPDX-License-Identifier: ${license}\n// Ported from: anomalyco/opencode@abc1234 packages/opencode/src/tool/edit.ts\nexport const x = 1;\n`;
const table = (license = "MIT") => `| File | Source | Commit | Original path | License | Best-of area |\n|---|---|---|---|---|---|\n| \`packages/tools/src/replacers.ts\` | anomalyco/opencode | abc1234 | packages/opencode/src/tool/edit.ts | ${license} | A3 |\n`;

test("a declared, attributed port passes", () => {
  const files = new Map([["packages/tools/src/replacers.ts", header()], ["packages/engine/src/engine.ts", "export {}"]]);
  assert.deepEqual(checkPorted(files, parsePortedTable(table())), []);
});

test("an undeclared port fails", () => {
  assert.deepEqual(checkPorted(new Map([["packages/tools/src/replacers.ts", header()]]), []), [
    'packages/tools/src/replacers.ts: has a "Ported from:" header but no row in PORTED.md',
  ]);
});

test("a listed file that's missing, or has no header, fails", () => {
  assert.match(checkPorted(new Map(), parsePortedTable(table())).join(), /listed in PORTED.md but the file doesn't exist/);
  assert.match(checkPorted(new Map([["packages/tools/src/replacers.ts", "export {}"]]), parsePortedTable(table())).join(), /no "Ported from:" header/);
});

test("license mismatches and disallowed licenses fail", () => {
  const files = new Map([["packages/tools/src/replacers.ts", header("Apache-2.0")]]);
  assert.match(checkPorted(files, parsePortedTable(table())).join(), /header license Apache-2.0 doesn't match PORTED.md \(MIT\)/);
  const gpl = new Map([["packages/tools/src/replacers.ts", header("GPL-3.0-only")]]);
  assert.match(checkPorted(gpl, parsePortedTable(table("GPL-3.0-only"))).join(), /isn't MIT or Apache-2.0/);
});

test("headers are read from the top of the file only", () => {
  assert.deepEqual(readPortedHeader(header()), { repo: "anomalyco/opencode", commit: "abc1234", path: "packages/opencode/src/tool/edit.ts", license: "MIT" });
  assert.equal(readPortedHeader(`${"\n".repeat(50)}// Ported from: a/b@abc1234 x.ts`), undefined);
});

test("Windows paths match PORTED.md's forward-slash paths", () => {
  const core = "D:\\a\\mermaide\\mermaide\\core";
  const file = path.win32.join(core, "packages", "tools", "src", "replacers.ts");
  assert.equal(portedPath(core, file, path.win32), "packages/tools/src/replacers.ts");
  assert.equal(portedPath("/repo/core", "/repo/core/packages/tools/src/replacers.ts", path.posix), "packages/tools/src/replacers.ts");
  // A Windows checkout can have CRLF line endings in PORTED.md and in the sources.
  const crlf = (text) => text.replaceAll("\n", "\r\n");
  const files = new Map([[portedPath(core, file, path.win32), crlf(header())]]);
  assert.deepEqual(checkPorted(files, parsePortedTable(crlf(table()))), []);
});

test("C sources are checked too (the sandbox's Landlock helper)", () => {
  for (const name of ["landlock-helper.c", "landlock.h", "bwrap.ts", "policy.sbpl"]) assert.match(name, PORTED_SOURCE);
  assert.doesNotMatch("README.md", PORTED_SOURCE);
});
