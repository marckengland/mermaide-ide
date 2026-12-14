import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("notice artifacts preserve exact texts and reject changed, removed, and added payloads", async (t) => {
  const { writeNoticeArtifact, verifyNoticeArtifact } = await import("../../build/scripts/notice-artifacts.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "notice-artifact-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = "Original Apache attribution\n";
  writeFileSync(path.join(directory, "bundle.js"), "module.exports = 1;\n");
  const entries = [{ identity: "fixture@1.0.0", license: "Apache-2.0", documents: [{ name: "NOTICE", text: original }, { name: "LICENSE", text: "Fixture license terms\n" }] }];
  writeNoticeArtifact({ directory, entries });
  const first = readFileSync(path.join(directory, "ThirdPartyNotices.txt"), "utf8");
  assert.ok(first.includes(original));
  assert.equal(verifyNoticeArtifact(directory).entries[0].identity, "fixture@1.0.0");
  writeNoticeArtifact({ directory, entries });
  assert.equal(readFileSync(path.join(directory, "ThirdPartyNotices.txt"), "utf8"), first);
  writeFileSync(path.join(directory, "bundle.js"), "module.exports = 2;\n");
  assert.throws(() => verifyNoticeArtifact(directory), /changed|stale|mismatch/i);
  writeFileSync(path.join(directory, "bundle.js"), "module.exports = 1;\n");
  writeFileSync(path.join(directory, "extra.wasm"), "new binary");
  assert.throws(() => verifyNoticeArtifact(directory), /inventory|added|stale|mismatch/i);
  rmSync(path.join(directory, "extra.wasm"));
  rmSync(path.join(directory, "ThirdPartyNotices.txt"));
  assert.throws(() => verifyNoticeArtifact(directory), /ENOENT|missing/i);
});

test("notice artifacts require license metadata and nonempty document entries", async (t) => {
  const { writeNoticeArtifact } = await import("../../build/scripts/notice-artifacts.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "notice-invalid-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, "nested"));
  writeFileSync(path.join(directory, "nested", "addon.node"), "synthetic binary");
  assert.throws(() => writeNoticeArtifact({ directory, entries: [{ identity: "addon@1", documents: [{ name: "LICENSE", text: "Terms" }] }] }), /license/i);
  assert.throws(() => writeNoticeArtifact({ directory, entries: [{ identity: "addon@1", license: "MIT", documents: [] }] }), /document|license/i);
});
