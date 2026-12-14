import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyNoticeArtifact, writeNoticeArtifact } from "../../build/scripts/notice-artifacts.mjs";

test("extension notices survive the existing source-map exclusion without ignoring runtime changes", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "notice-extension-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "extension.js"), "original bundle");
  writeFileSync(path.join(directory, "extension.js.map"), "source map");
  writeNoticeArtifact({ directory, excludeSourceMaps: true, entries: [{ identity: "fixture@1", license: "MIT", documents: [{ name: "LICENSE", text: "Original terms" }] }] });
  rmSync(path.join(directory, "extension.js.map"));
  assert.equal(verifyNoticeArtifact(directory).excludeSourceMaps, true);
  writeFileSync(path.join(directory, "extension.js"), "changed bundle");
  assert.throws(() => verifyNoticeArtifact(directory), /mismatch|stale|changed/i);
});
