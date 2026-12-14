import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as collector from "../../core/bundled-notices.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "notice-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = (name, version = "1.0.0", license = "MIT", text = "Synthetic license text\n") => {
    const directory = path.join(root, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, version, license }));
    if (text !== null) writeFileSync(path.join(directory, "LICENSE"), text);
    return directory;
  };
  return { root, pkg };
}

test("complete entries cover scoped and nested bundle inputs and preserve Apache notices", (t) => {
  const { root, pkg } = fixture(t);
  const directory = pkg("@fixture/first", "1.2.3", "Apache-2.0");
  writeFileSync(path.join(directory, "NOTICE"), "Keep this attribution verbatim.\n");
  const nested = pkg("@fixture/first/node_modules/nested");
  writeFileSync(path.join(nested, "package.json"), JSON.stringify({ name: "nested", version: "1.0.0", license: "MIT" }));
  const inputs = ["node_modules/@fixture/first/index.js", "node_modules/@fixture/first/node_modules/nested/index.js"];
  const entries = collector.collectBundledNoticeEntries({ root, inputs });
  assert.deepEqual(entries.map((entry) => entry.identity), ["@fixture/first@1.2.3", "nested@1.0.0"]);
  assert.equal(entries[0].license, "Apache-2.0");
  assert.equal(entries[0].documents.find((document) => document.name === "NOTICE").text, "Keep this attribution verbatim.\n");
  assert.deepEqual(collector.collectBundledNoticeEntries({ root, inputs: [...inputs].reverse() }), entries);
});

test("strict collection refuses missing metadata and empty licenses", (t) => {
  const { root, pkg } = fixture(t);
  pkg("unknown", "1.0.0", null);
  assert.throws(() => collector.collectBundledNoticeEntries({ root, inputs: ["node_modules/unknown/index.js"] }), /license metadata/i);
  pkg("empty", "1.0.0", "MIT", " \n");
  assert.throws(() => collector.collectBundledNoticeEntries({ root, inputs: ["node_modules/empty/index.js"] }), /empty.*license|license.*empty/i);
});

test("fallbacks require the exact version, reviewed bytes, and containment through parent symlinks", (t) => {
  const { root, pkg } = fixture(t);
  pkg("omitted", "1.0.0", "MIT", null);
  const reviewed = path.join(root, "core", "licenses");
  mkdirSync(reviewed, { recursive: true });
  const text = "Reviewed license text\n";
  writeFileSync(path.join(reviewed, "omitted.LICENSE"), text);
  const pin = { file: "core/licenses/omitted.LICENSE", sha256: createHash("sha256").update(text).digest("hex"), source: "https://example.com/upstream/LICENSE" };
  const inputs = ["node_modules/omitted/index.js"];
  assert.throws(() => collector.collectBundledNoticeEntries({ root, inputs, overrides: { "omitted@0.9.0": pin } }), /license.*missing/i);
  const overrides = { "omitted@1.0.0": pin };
  assert.equal(collector.collectBundledNoticeEntries({ root, inputs, overrides })[0].documents[0].text, text);
  writeFileSync(path.join(reviewed, "omitted.LICENSE"), "Changed text\n");
  assert.throws(() => collector.collectBundledNoticeEntries({ root, inputs, overrides }), /hash mismatch/i);
  const outside = path.join(root, "elsewhere"); mkdirSync(outside); writeFileSync(path.join(outside, "LICENSE"), text);
  symlinkSync(outside, path.join(reviewed, "linked"), "junction");
  assert.throws(() => collector.collectBundledNoticeEntries({ root, inputs, overrides: { "omitted@1.0.0": { ...pin, file: "core/licenses/linked/LICENSE" } } }), /escape|symlink|reviewed directory/i);
});
