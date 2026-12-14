import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findViolations, lockedPackages, normalizeLicense } from "../check-licenses.mjs";
import { satisfies } from "../lib/spdx.mjs";

const policy = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "license-policy.json"), "utf8"));
const pkg = (name, license) => ({ name, version: "1.0.0", license, path: `node_modules/${name}` });
const problems = (packages) => findViolations(packages, policy).map((v) => `${v.name}: ${v.problem}`);

test("permissive licenses pass", () => {
  assert.deepEqual(problems([pkg("a", "MIT"), pkg("b", "Apache-2.0"), pkg("c", "BSD-3-Clause"), pkg("d", "ISC"), pkg("e", "MPL-2.0")]), []);
});

test("copyleft, source-available, and non-commercial licenses fail", () => {
  assert.deepEqual(
    problems([pkg("g", "GPL-3.0-only"), pkg("ag", "AGPL-3.0-or-later"), pkg("lg", "LGPL-2.1"), pkg("el", "Elastic-2.0"), pkg("nc", "CC-BY-NC-4.0"), pkg("bu", "BUSL-1.1")]),
    ["g: license is on the denylist", "ag: license is on the denylist", "lg: license is on the denylist", "el: license is on the denylist", "nc: license is on the denylist", "bu: license is on the denylist"],
  );
});

test("OR passes when one alternative is allowed, AND needs both", () => {
  assert.deepEqual(problems([pkg("dual", "(MIT OR GPL-3.0-only)")]), []);
  assert.deepEqual(problems([pkg("both", "MIT AND GPL-3.0-only")]), ["both: license is on the denylist"]);
  assert.equal(satisfies("MIT OR GPL-2.0 AND BSD-2-Clause", (id) => id !== "GPL-2.0"), true);
  assert.equal(satisfies("(MIT OR GPL-2.0) AND GPL-3.0", (id) => !id.startsWith("GPL")), false);
});

test("missing and unparseable licenses fail", () => {
  assert.deepEqual(problems([pkg("none", undefined)]), ["none: no license declared"]);
  assert.match(problems([pkg("bad", "MIT AND")])[0], /^bad: unparseable license/);
});

test("an exact exception allows one version only", () => {
  const withException = { ...policy, exceptions: [{ package: "g", version: "1.0.0", reason: "test" }] };
  assert.equal(findViolations([pkg("g", "GPL-3.0-only")], withException).length, 0);
  assert.equal(findViolations([{ ...pkg("g", "GPL-3.0-only"), version: "1.0.1" }], withException).length, 1);
});

test("license field shapes are normalized", () => {
  assert.equal(normalizeLicense("MIT"), "MIT");
  assert.equal(normalizeLicense({ type: "ISC" }), "ISC");
  assert.equal(normalizeLicense(["MIT", "Apache-2.0"]), "(MIT) OR (Apache-2.0)");
  assert.equal(normalizeLicense(""), undefined);
});

test("lockfile parsing skips the root and workspace links", () => {
  const lock = {
    packages: {
      "": { name: "mermaide" },
      "core/packages/engine": { name: "@mermaide/engine" },
      "node_modules/@mermaide/engine": { link: true },
      "node_modules/zod": { version: "4.4.3", license: "MIT" },
      "node_modules/a/node_modules/b": { version: "2.0.0", license: "ISC" },
    },
  };
  assert.deepEqual(
    lockedPackages(lock).map((p) => `${p.name}@${p.version}:${p.license}`),
    ["zod@4.4.3:MIT", "b@2.0.0:ISC"],
  );
});
