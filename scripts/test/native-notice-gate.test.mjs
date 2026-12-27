import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as artifacts from "../../build/scripts/notice-artifacts.mjs";

test("the compressed offline Windows interpreter requires its own native review", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "offline-node-notices-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binary = "node_modules/@mermaide/windows-private/offline-node.exe.zst";
  mkdirSync(path.dirname(path.join(directory, binary)), { recursive: true });
  writeFileSync(path.join(directory, binary), "offline runtime");
  const entries = [{ identity: "runtime", license: "MIT", documents: [{ name: "LICENSE", text: "Embedded notices" }] }];
  artifacts.writeNoticeArtifact({ directory, entries });
  assert.throws(() => artifacts.assertNoticeArtifactReleasable(directory), /native.*review.*incomplete/i);
});

test("a wrapper license cannot authorize an unreviewed embedded native dependency closure", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "native-notice-gate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binary = "node_modules/addon/addon.node";
  mkdirSync(path.dirname(path.join(directory, binary)), { recursive: true });
  writeFileSync(path.join(directory, binary), "native payload");
  const entries = [{ identity: "wrapper@1", license: "MIT", documents: [{ name: "LICENSE", text: "Wrapper terms\n" }] }];
  artifacts.writeNoticeArtifact({ directory, entries });
  assert.throws(() => artifacts.assertNoticeArtifactReleasable(directory), /native.*review.*incomplete/i);
  const review = { sha256: createHash("sha256").update("native payload").digest("hex"), components: ["wrapper@1", "embedded@2"], evidence: "Reviewed immutable build inventory" };
  artifacts.writeNoticeArtifact({ directory, entries, nativeReviews: { [binary]: review } });
  assert.throws(() => artifacts.assertNoticeArtifactReleasable(directory), /native.*review.*incomplete/i);
  entries.push({ identity: "embedded@2", license: "MIT", documents: [{ name: "LICENSE", text: "Embedded component terms\n" }] });
  artifacts.writeNoticeArtifact({ directory, entries, nativeReviews: { [binary]: review } });
  assert.equal(artifacts.assertNoticeArtifactReleasable(directory), true);
  writeFileSync(path.join(directory, binary), "different native payload");
  artifacts.writeNoticeArtifact({ directory, entries, nativeReviews: { [binary]: review } });
  assert.throws(() => artifacts.assertNoticeArtifactReleasable(directory), /native.*review.*incomplete/i);
});
